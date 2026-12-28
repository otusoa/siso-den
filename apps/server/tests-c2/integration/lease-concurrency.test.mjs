import { afterAll, afterEach, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest'
import { drizzle } from 'drizzle-orm/node-postgres'
import { run as runGraphileWorker } from 'graphile-worker'
import {
  makePools, defaultStorageRoot, seedC2Fixture, ensureC2Budget, resetBudgetCounters,
  makeTestProfileBody, permitRightsInput, actorOf, previewRequestFor, ADMIN_DB_URL,
} from '../helpers.mjs'
import { registerRightsRevision } from '../../src/c2/rights.ts'
import { registerProviderProfileRevision } from '../../src/c2/provider-profile.ts'
import { createC2Preview, confirmC2Preview } from '../../src/c2/preview-service.ts'
import { transitionCostInTx } from '../../src/c2/budget-ledger.ts'
import { withTx } from '../../src/c2/tx.ts'
import {
  cancelC2Run, processC2Run, createC2TransferTask, reapExpiredC2Leases,
} from '../../src/c2/worker.ts'
import { guardedFetchSend } from '../../src/c2/guarded-fetch.ts'
import { startC2LocalStub } from '../../src/c2/local-stub.ts'

let pools
let storageRoot
let budgetId
const profileKey = `pk-lease-${Date.now().toString(36)}`

beforeAll(async () => {
  pools = makePools()
  storageRoot = defaultStorageRoot()
  budgetId = await ensureC2Budget(pools.admin, 2000)
  const fx0 = await seedC2Fixture(pools.admin, storageRoot)
  await registerProviderProfileRevision(pools.admin, actorOf(fx0, 'owner', fx0.ownerId), makeTestProfileBody(profileKey))
})

beforeEach(async () => {
  // 先行テストやConfirmで残ったジョブが本テストのRunnerに拾われないよう、実行前にテスト用ジョブを空にする
  await pools.admin.query(`delete from graphile_worker._private_jobs`)
})

afterEach(async () => {
  await pools.admin.query(`delete from graphile_worker._private_jobs`)
})

afterAll(async () => {
  await pools?.app.end()
  await pools?.admin.end()
})

async function confirmedRun() {
  await resetBudgetCounters(pools.admin, budgetId, 2000)
  const fx = await seedC2Fixture(pools.admin, storageRoot)
  await registerRightsRevision(pools.app, actorOf(fx, 'owner', fx.ownerId), permitRightsInput(fx.sourceId))
  const pv = await createC2Preview(pools.app, actorOf(fx), fx.sourceId, previewRequestFor(fx, profileKey), { storageRoot })
  expect(pv.status).toBe(201)
  const conf = await confirmC2Preview(pools.app, {
    previewId: pv.body.previewId, actor: actorOf(fx), body: { previewDigest: pv.body.previewDigest, consentAccepted: true },
  })
  expect(conf.status).toBe(201)
  return { fx, previewId: pv.body.previewId, runId: conf.body.runId }
}

async function budgetRow() {
  return (await pools.admin.query(`select limit_cents, reserved_cents, used_cents, uncertain_cents from siso.budgets where id=$1`, [budgetId])).rows[0]
}

async function runRow(runId) {
  return (await pools.admin.query(`select status, result from siso.runs where id=$1`, [runId])).rows[0]
}

async function reservationRow(runId) {
  return (await pools.admin.query(`select state, reserved_cents, charged_cents, attempt_id from siso.budget_reservations where run_id=$1`, [runId])).rows[0]
}

async function attemptsFor(runId) {
  return (await pools.admin.query(`select id, outcome, cost_cents, result from siso.attempts where run_id=$1 order by seq`, [runId])).rows
}

async function ledgerFor(runId) {
  return (await pools.admin.query(
    `select kind, reserved_delta, spent_delta, uncertain_delta from siso.budget_ledger_entries where meta->>'runId'=$1 or reservation_id in (select id from siso.budget_reservations where run_id=$1::uuid) order by created_at, id`,
    [runId],
  )).rows
}

async function eventsFor(attemptId) {
  return (await pools.admin.query(
    `select event_seq, comm_state, cost_state from siso.attempt_transfer_events where attempt_id=$1 order by event_seq`, [attemptId],
  )).rows
}

async function artifactsFor(runId) {
  return (await pools.admin.query(`select id, kind from siso.artifacts where run_id=$1`, [runId])).rows
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

async function waitForBlockedBy(blockerPid) {
  for (let i = 0; i < 250; i++) {
    const { rows } = await pools.admin.query(
      'select pid from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
      [blockerPid],
    )
    if (rows.length) return rows[0].pid
    await sleep(20)
  }
  throw new Error(`PID ${blockerPid} によるロック待機が見つかりません`)
}

function observePool(pool, query) {
  return {
    query: pool.query.bind(pool),
    async connect() {
      const client = await pool.connect()
      return {
        query: (...args) => query(client, ...args),
        release: client.release.bind(client),
      }
    },
  }
}

describe('C2 並行Worker・Lease・定期回収の不変条件（隔離DB・ローカルstubのみ）', () => {
  it('旧ロック順序はRunとAttemptの交差で40P01になる', async () => {
    const { runId } = await confirmedRun()
    await pools.admin.query(
      `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents) values ($1,1,'test','dispatch_started',5)`,
      [runId],
    )
    const [control, completion, recovery] = await Promise.all([
      pools.admin.connect(), pools.app.connect(), pools.app.connect(),
    ])
    let recoveryResult
    let completionResult
    const finish = async (client, query) => {
      try { await query(); return null }
      catch (error) { return error.code }
      finally { await client.query('rollback') }
    }
    try {
      await Promise.all([control, completion, recovery].map(client => client.query('begin')))
      await control.query('select pg_advisory_xact_lock(73950, hashtext($1))', [budgetId])
      await completion.query('select id from siso.runs where id=$1 for update', [runId])
      await recovery.query('select id from siso.attempts where run_id=$1 for update', [runId])
      recoveryResult = finish(recovery, async () => {
        await recovery.query('select pg_advisory_xact_lock(73950, hashtext($1))', [budgetId])
        await recovery.query('select id from siso.runs where id=$1 for update', [runId])
      })
      expect(await waitForBlockedBy(control.processID)).toBe(recovery.processID)
      completionResult = finish(completion, () => completion.query(
        'select id from siso.attempts where run_id=$1 for update', [runId],
      ))
      expect(await waitForBlockedBy(recovery.processID)).toBe(completion.processID)
      await control.query('commit')
      expect(await Promise.all([completionResult, recoveryResult])).toEqual(expect.arrayContaining([null, '40P01']))
    } finally {
      await control.query('rollback')
      if (!completionResult) await completion.query('rollback')
      if (!recoveryResult) await recovery.query('rollback')
      await Promise.allSettled([completionResult, recoveryResult])
      for (const client of [control, completion, recovery]) client.release()
      await pools.admin.query(`update siso.attempts set outcome='unknown' where run_id=$1`, [runId])
      await cancelC2Run(pools.app, runId)
    }
  })

  it('応答記録後の有効リースを保護し、成果確定中の実デッドロックから同じ応答を再試行で確定する', async () => {
    const { runId } = await confirmedRun()
    const stub = await startC2LocalStub()
    const recorded = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const completionStarted = Promise.withResolvers()
    const control = await pools.admin.connect()
    let responseUpdate = false
    let deadlocks = 0
    let opposing
    let paused = false
    const ownerPool = observePool(pools.app, async (client, sql, params) => {
      try {
        if (sql.includes('pg_advisory_xact_lock(73950') && responseUpdate) completionStarted.resolve()
        const result = await client.query(sql, params)
        if (sql.includes("'settlementExpiresAt'")) responseUpdate = true
        if (sql === 'commit' && responseUpdate && !paused) {
          paused = true
          recorded.resolve()
          await resume.promise
        }
        return result
      } catch (error) {
        if (error.code === '40P01') deadlocks++
        throw error
      }
    })
    const input = { runId, storageRoot, localStub: { host: '127.0.0.1', port: stub.port } }
    const owner = processC2Run({ ...input, pool: ownerPool })
    const ownerEnded = owner.then(() => { throw new Error('応答確定前にWorkerが終了しました') })
    try {
      await Promise.race([recorded.promise, ownerEnded])
      await pools.admin.query(`update siso.attempts set created_at=now()-interval '5 minutes' where run_id=$1`, [runId])
      expect(await processC2Run({ ...input, pool: pools.app })).toMatchObject({
        code: 'SETTLEMENT_IN_FLIGHT', inFlight: true, httpSent: false,
      })
      const noCandidateLocks = observePool(pools.app, (client, ...args) => {
        if (args[0].includes('for update') && args[1]?.includes(runId)) {
          throw new Error('有効な成果確定リースを持つRunをロックしました')
        }
        return client.query(...args)
      })
      expect((await reapExpiredC2Leases(noCandidateLocks)).errors).toBe(0)
      expect((await reservationRow(runId)).state).toBe('reserved')
      expect((await ledgerFor(runId)).map(({ kind }) => kind)).toEqual(['reserve'])
      await pools.admin.query(
        `update siso.attempts set result=jsonb_set(result::jsonb, '{settlementExpiresAt}', to_jsonb(now()-interval '1 second'))::text where run_id=$1`,
        [runId],
      )

      await control.query('begin')
      await control.query("set local deadlock_timeout = '5s'")
      await control.query('select pg_advisory_xact_lock(73950, hashtext($1))', [budgetId])
      resume.resolve()
      await Promise.race([completionStarted.promise, ownerEnded])
      const ownerPid = await waitForBlockedBy(control.processID)
      opposing = control.query('select id from siso.runs where id=$1 for update', [runId]).then(
        async () => { await control.query('commit') },
        async (error) => { await control.query('rollback'); throw error },
      )
      expect(await waitForBlockedBy(ownerPid)).toBe(control.processID)
      await opposing
      expect(await owner).toMatchObject({ confirmedArtifact: true })
      expect(deadlocks).toBe(1)
      expect(await artifactsFor(runId)).toHaveLength(1)
      expect((await ledgerFor(runId)).map(({ kind }) => kind)).toEqual(['reserve', 'settle'])
      expect(stub.entries).toHaveLength(1)
    } finally {
      resume.resolve()
      if (opposing) await opposing.catch(() => {})
      await control.query('rollback')
      control.release()
      await owner.catch(() => {})
      await stub.close()
    }
  })

  it.each(['期限付き', '旧データ'])('応答記録後に期限切れの%sリースを並行回収しても保守確保は1回だけ', async (format) => {
    const { runId } = await confirmedRun()
    const stub = await startC2LocalStub()
    const control = await pools.admin.connect()
    let competing
    try {
      const { rows: [attempt] } = await pools.admin.query(
        `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result, created_at)
         values ($1,1,'test','response_received',5,$2,now()-interval '5 minutes') returning id`,
        [runId, JSON.stringify(format === '旧データ' ? {} : { settlementExpiresAt: '2000-01-01T00:00:00Z' })],
      )
      await control.query('begin')
      await control.query('select pg_advisory_xact_lock(73950, hashtext($1))', [budgetId])
      const first = reapExpiredC2Leases(pools.app)
      competing = first
      const reaperPid = await waitForBlockedBy(control.processID)
      const worker = processC2Run({ pool: pools.app, runId, storageRoot, localStub: { host: '127.0.0.1', port: stub.port } })
      const others = Array.from({ length: 4 }, () => reapExpiredC2Leases(pools.app))
      competing = Promise.all([worker, first, ...others])
      await waitForBlockedBy(reaperPid)
      await control.query('commit')
      const [workerResult, ...batch] = await competing
      expect(workerResult.httpSent).toBe(false)
      expect(batch.map(({ errors }) => errors)).toEqual([0, 0, 0, 0, 0])
      expect(batch.flatMap(({ reaped }) => reaped).filter(r => r.runId === runId)).toHaveLength(1)
      expect((await runRow(runId)).status).toBe('failed')
      expect((await attemptsFor(runId))[0].outcome).toBe('response_received')
      expect((await reservationRow(runId)).state).toBe('uncertain')
      expect((await ledgerFor(runId)).map(({ kind }) => kind)).toEqual(['reserve', 'uncertain'])
      expect(await eventsFor(attempt.id)).toMatchObject([{ comm_state: 'response_received', cost_state: 'uncertain' }])
      expect(stub.entries).toHaveLength(0)
    } finally {
      await control.query('rollback')
      control.release()
      await competing?.catch(() => {})
      await stub.close()
    }
  })

  it('取消中に予約更新が失敗するとRunの取消もロールバックする', async () => {
    const { runId } = await confirmedRun()
    const pool = observePool(pools.app, async (client, sql, params) => {
      if (sql.includes('update siso.budget_reservations')) await client.query('select 1/0')
      return client.query(sql, params)
    })
    await expect(cancelC2Run(pool, runId)).rejects.toMatchObject({ code: '22012' })
    expect((await runRow(runId)).status).toBe('pending')
    expect((await reservationRow(runId)).state).toBe('reserved')
    expect((await ledgerFor(runId)).map(({ kind }) => kind)).toEqual(['reserve'])
    expect(await cancelC2Run(pools.app, runId)).toBe(true)
    expect((await runRow(runId)).status).toBe('cancelled')
    expect((await reservationRow(runId)).state).toBe('released')
  })

  it.each([false, true])('preDispatchと取消の競合後に予約が残らない（送信開始が先=%s）', async (dispatchFirst) => {
    const { runId } = await confirmedRun()
    const stub = await startC2LocalStub()
    const boundary = Promise.withResolvers()
    const resume = Promise.withResolvers()
    let pauseAtCommit = false
    let dispatchPid
    const pool = observePool(pools.app, async (client, sql, params) => {
      const result = await client.query(sql, params)
      if (dispatchFirst && sql.includes("set outcome='dispatch_started'")) {
        dispatchPid = client.processID
        boundary.resolve()
        await resume.promise
      }
      if (!dispatchFirst && sql.includes('update siso.budget_reservations set attempt_id')) pauseAtCommit = true
      if (pauseAtCommit && sql === 'commit') {
        pauseAtCommit = false
        boundary.resolve()
        await resume.promise
      }
      return result
    })
    const worker = processC2Run({ pool, runId, storageRoot, localStub: { host: '127.0.0.1', port: stub.port } })
    let cancellation
    try {
      await Promise.race([
        boundary.promise,
        worker.then(() => { throw new Error('競合境界の前にWorkerが終了しました') }),
      ])
      cancellation = cancelC2Run(pools.app, runId)
      if (dispatchFirst) await waitForBlockedBy(dispatchPid)
      else expect(await cancellation).toBe(true)
      resume.resolve()
      expect(await cancellation).toBe(true)
      await worker
      expect((await runRow(runId)).status).toBe('cancelled')
      expect((await reservationRow(runId)).state).toBe(dispatchFirst ? 'uncertain' : 'released')
      expect(stub.entries).toHaveLength(dispatchFirst ? 1 : 0)
      expect(await artifactsFor(runId)).toHaveLength(0)
    } finally {
      resume.resolve()
      await Promise.allSettled([worker, cancellation])
      await stub.close()
    }
  })

  it('C1の取消APIは従来どおり取消・重複取消・終了済みの拒否を返す', async () => {
    const fx = await seedC2Fixture(pools.admin, storageRoot)
    const { rows: [run] } = await pools.admin.query(
      `insert into siso.runs (kind, source_id, input_version, original_file_id, status, created_by)
       values ('ocr_evaluate',$1,1,$2,'pending',$3) returning id`,
      [fx.sourceId, fx.originalFileId, fx.actorId],
    )
    const auth = await import('../../src/auth/auth.ts')
    const db = await import('../../src/db/connection.ts')
    const authSpy = vi.spyOn(auth, 'getAuth').mockReturnValue({ api: { getSession: async () => ({ user: actorOf(fx) }) } })
    const dbSpy = vi.spyOn(db, 'getDatabase').mockReturnValue(drizzle(pools.app))
    try {
      const { default: handler } = await import('../../src/api/runs/[id]/cancel.post.ts')
      const input = { req: new Request('http://127.0.0.1/api/runs/cancel', { method: 'POST' }), context: { params: { id: run.id } } }
      for (let i = 0; i < 2; i++) {
        const response = await handler(input)
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ id: run.id, kind: 'ocr_evaluate', status: 'cancelled' })
      }
      const finished = await handler({ ...input, context: { params: { id: fx.ocrRunId } } })
      expect(finished.status).toBe(409)
      expect(await finished.json()).toMatchObject({ error: { code: 'RUN_NOT_CANCELLABLE' } })
    } finally {
      authSpy.mockRestore()
      dbSpy.mockRestore()
    }
  })

  it.each([
    ['40P01', false, 3],
    ['40001', false, 3],
    ['23514', false, 1],
    ['40001', true, 1],
    ['ECONNRESET', true, 1],
  ])('SQLSTATE %s、COMMIT時=%s の試行回数は %i 回', async (code, atCommit, expected) => {
    let attempts = 0
    const connections = new Set()
    const error = Object.assign(new Error('テスト用エラー'), { code })
    const pool = observePool(pools.app, async (client, sql, params) => {
      if (sql === 'begin') connections.add(client.processID)
      if (atCommit && sql === 'commit') {
        if (code === 'ECONNRESET') await client.query(sql)
        throw error
      }
      return client.query(sql, params)
    })
    await expect(withTx(pool, async () => {
      attempts++
      if (!atCommit) throw error
    })).rejects.toBe(error)
    expect(attempts).toBe(expected)
    expect(connections.size).toBe(expected)
  })

  it('内側の独立したトランザクションを含む処理を再実行しない', async () => {
    let outer = 0
    let inner = 0
    const error = Object.assign(new Error('テスト用エラー'), { code: '40P01' })
    await expect(withTx(pools.app, async () => {
      outer++
      await withTx(pools.app, async () => {
        inner++
        throw error
      })
    })).rejects.toBe(error)
    expect({ outer, inner }).toEqual({ outer: 1, inner: 1 })
  })

  it('同一Runへ2つのWorkerが同時実行されても新規HTTP送信・Attempt・精算・成果は1回ずつで、敗者側は予約を解放しない', async () => {
    const stub = await startC2LocalStub({ behavior: { mode: 'delay', delayMs: 200 } })
    try {
      for (let round = 0; round < 3; round++) {
        const { runId } = await confirmedRun()
        const b0 = await budgetRow()
        const results = await Promise.all([
          processC2Run({ pool: pools.app, runId, storageRoot, leaseMs: 60_000, localStub: { host: '127.0.0.1', port: stub.port } }),
          processC2Run({ pool: pools.app, runId, storageRoot, leaseMs: 60_000, localStub: { host: '127.0.0.1', port: stub.port } }),
        ])
        // 1 Previewにつき新規送信は1回のみ（両者が同時に走ってもHTTPは1回）
        expect(stub.entries.length).toBe(round + 1)
        expect(results.some(r => r.httpSent)).toBe(true)
        // 非送信側が他Workerの予約・Runを失敗させていない
        const loser = results.find(r => !r.httpSent)
        if (loser) expect(loser.inFlight || loser.code).toBeTruthy()

        const run = await runRow(runId)
        expect(run.status).toBe('succeeded')
        const atts = await attemptsFor(runId)
        expect(atts).toHaveLength(1)
        expect(atts[0].outcome).toBe('response_received')
        const arts = await artifactsFor(runId)
        expect(arts).toHaveLength(1)
        expect(arts[0].kind).toBe('ocr_evaluation')

        const res = await reservationRow(runId)
        expect(res.state).toBe('settled')
        const charged = Number(atts[0].cost_cents)
        expect(charged).toBeGreaterThan(0)
        const b1 = await budgetRow()
        expect(Number(b1.used_cents)).toBe(Number(b0.used_cents) + charged)
        expect(Number(b1.uncertain_cents)).toBe(Number(b0.uncertain_cents))
        expect(Number(b1.reserved_cents)).toBe(0) // 予約分が全額精算へ移り残り0

        const ledger = await ledgerFor(runId)
        expect(ledger.map(l => l.kind).sort()).toEqual(['reserve', 'settle']) // release が混入しない
        expect(ledger.reduce((acc, l) => acc + Number(l.spent_delta), 0)).toBe(charged)

        // 完了後にさらにWorkerや回収が走ってもHTTP・成果・台帳は増えない
        await processC2Run({ pool: pools.app, runId, storageRoot, localStub: { host: '127.0.0.1', port: stub.port } })
        await reapExpiredC2Leases(pools.app, { leaseMs: 60_000 })
        expect(stub.entries.length).toBe(round + 1)
        expect(await artifactsFor(runId)).toHaveLength(1)
        expect(await ledgerFor(runId)).toHaveLength(2)
      }
    } finally {
      await stub.close()
    }
  }, 60_000)

  it('有効Lease中の send_pending に対し、Guarded Fetch の拒否判定が来ても Attempt を denied に上書きせず予約も解放しない', async () => {
    const { runId, previewId } = await confirmedRun()
    const ins = await pools.admin.query(
      `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result) values ($1,1,'c2-local-stub','send_pending',5,$2::text) returning id`,
      [runId, JSON.stringify({ stage: 'pre_dispatch_record', commState: 'send_pending' })],
    )
    const attemptId = ins.rows[0].id
    const b0 = await budgetRow()

    // URL不整合で pre-record 拒否（denyBeforeRecord → recordDeniedAttempt）へ到達させる
    const r = await guardedFetchSend({
      pool: pools.app, runId, previewId, method: 'POST',
      url: 'https://opencode.ai/wrong-path',
      headers: { Authorization: 'Bearer c2-local-stub-dummy-bearer-not-a-real-key', 'Content-Type': 'application/json' },
      body: '{}',
      expected: {
        endpointOrigin: 'https://opencode.ai', endpointPath: '/inference/openai/v1/chat/completions',
        requestBodySha256: 'x', modelId: 'm', providerProfileRevisionId: '00000000-0000-0000-0000-000000000000',
        gatewayId: null, finalProviderId: 'f', rightsRevisionIds: [], policyVersion: 'p', previewId,
        previewDigest: 'd', payloadDigest: 'p', estimatedCostCents: 5,
      },
      apiKey: 'c2-local-stub-dummy-bearer-not-a-real-key',
      localStub: { host: '127.0.0.1', port: 1 },
      policyEval: async () => ({ allowed: true, policyVersion: 'p' }),
    })

    expect(r.ok).toBe(false)
    expect(r.httpSent).toBe(false)
    expect(r.nonInterfering).toBe(true)
    expect(r.inFlight).toBe(true)

    const att = (await pools.admin.query(`select outcome from siso.attempts where id=$1`, [attemptId])).rows[0]
    expect(att.outcome).toBe('send_pending') // 上書きされていない
    expect(await attemptsFor(runId)).toHaveLength(1)
    expect((await reservationRow(runId)).state).toBe('reserved') // 予約も解放されていない
    expect(Number((await budgetRow()).reserved_cents)).toBe(Number(b0.reserved_cents))
    const ledger = await ledgerFor(runId)
    expect(ledger.map(l => l.kind)).toEqual(['reserve'])
    expect(await eventsFor(attemptId)).toHaveLength(0)
    expect((await runRow(runId)).status).toBe('pending')
  })

  it('有効Leaseを持つ dispatch_started 実行中に後続Workerと定期回収が走っても非干渉で、完了後の成果確定と精算は正確に1回行われる', async () => {
    const stub = await startC2LocalStub({ behavior: { mode: 'delay', delayMs: 800 } })
    try {
      const { runId } = await confirmedRun()
      const b0 = await budgetRow()
      const ownerPromise = processC2Run({ pool: pools.app, runId, storageRoot, leaseMs: 60_000, timeoutMs: 5000, localStub: { host: '127.0.0.1', port: stub.port } })

      // 送信前記録と dispatch_started commit 後の HTTP 待機中まで待つ
      const deadline = Date.now() + 10_000
      while (stub.entries.length === 0 && Date.now() < deadline) await sleep(25)
      await sleep(80)
      expect(stub.entries.length).toBe(1)
      expect((await attemptsFor(runId))[0].outcome).toBe('dispatch_started')

      // 定期回収と別Workerを同時に当てる（有効lease中なので誰も回収・予約解放・Run失敗化しない）
      const [reapRes, otherRes] = await Promise.all([
        reapExpiredC2Leases(pools.app, { leaseMs: 60_000, timeoutMs: 5000 }),
        processC2Run({ pool: pools.app, runId, storageRoot, leaseMs: 60_000, timeoutMs: 5000, localStub: { host: '127.0.0.1', port: stub.port } }),
      ])
      expect(reapRes.reaped.filter(x => x.runId === runId)).toHaveLength(0)
      expect(otherRes.httpSent).toBe(false)
      expect(otherRes.inFlight).toBe(true)
      expect((await reservationRow(runId)).state).toBe('reserved')
      expect((await runRow(runId)).status).not.toBe('failed')

      const owner = await ownerPromise
      expect(owner.confirmedArtifact).toBe(true)
      expect(stub.entries.length).toBe(1)
      const run = await runRow(runId)
      expect(run.status).toBe('succeeded')
      expect(await artifactsFor(runId)).toHaveLength(1)

      const atts = await attemptsFor(runId)
      expect(atts).toHaveLength(1)
      expect(atts[0].outcome).toBe('response_received')
      const charged = Number(atts[0].cost_cents)
      expect((await reservationRow(runId)).state).toBe('settled')
      const b1 = await budgetRow()
      expect(Number(b1.used_cents)).toBe(Number(b0.used_cents) + charged)
      expect(Number(b1.reserved_cents)).toBe(0) // reserved 5 が used へ移動し残り0
      expect(Number(b1.uncertain_cents)).toBe(Number(b0.uncertain_cents))
      const ledger = await ledgerFor(runId)
      expect(ledger.map(l => l.kind).sort()).toEqual(['reserve', 'settle'])
    } finally {
      await stub.close()
    }
  }, 30_000)

  it('クラッシュ後の期限切れ回収: send_pending は未送信として全額返却し、回収の重複実行でも台帳・イベント・HTTPは増えない', async () => {
    const { runId } = await confirmedRun()
    await pools.admin.query(
      `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result, created_at) values ($1,1,'c2-local-stub','send_pending',5,'{"commState":"send_pending"}', now() - interval '10 minutes')`,
      [runId],
    )
    const b0 = await budgetRow()
    expect(Number(b0.reserved_cents)).toBe(5)

    // 5並行で同じ期限切れAttemptを回収させる（重複回収の同時実行）
    const batch = await Promise.all(Array.from({ length: 5 }, () => reapExpiredC2Leases(pools.app, { leaseMs: 60_000 })))
    const mine = batch.flatMap(r => r.reaped).filter(x => x.runId === runId)
    expect(mine).toHaveLength(1) // 遷移の勝者は1回のみ
    expect(mine[0]).toMatchObject({ fromOutcome: 'send_pending', toOutcome: 'failed_before_dispatch', costState: 'released' })

    expect((await attemptsFor(runId))[0].outcome).toBe('failed_before_dispatch')
    expect((await reservationRow(runId)).state).toBe('released')
    expect((await runRow(runId)).status).toBe('failed')
    const b1 = await budgetRow()
    expect(Number(b1.reserved_cents)).toBe(0)
    expect(Number(b1.used_cents)).toBe(0)
    expect(Number(b1.uncertain_cents)).toBe(0)
    const ledger = await ledgerFor(runId)
    expect(ledger.map(l => l.kind).sort()).toEqual(['release', 'reserve'])
    expect(Number(ledger.find(l => l.kind === 'release').reserved_delta)).toBe(-5)

    // 再度の定期回収・通常Worker実行でも状態・台帳件数は一切変わらない
    const again = await reapExpiredC2Leases(pools.app, { leaseMs: 60_000 })
    expect(again.reaped.filter(x => x.runId === runId)).toHaveLength(0)
    expect(await ledgerFor(runId)).toHaveLength(2)
    expect(await eventsFor(mine[0].attemptId)).toHaveLength(1) // 手動INSERTではイベント未追記のため回収遷移の1件のみ
  })

  it('クラッシュ後の期限切れ回収: dispatch_started は到達不明 unknown かつ uncertain 保守確保となり、決して0円解放されない', async () => {
    const { runId } = await confirmedRun()
    // 実フローでは Attempt 作成（send_pending）の後に dispatchStartedAt が記録されるため、両時刻とも10分前の不整合のない値にする
    await pools.admin.query(
      `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result, created_at) values ($1,1,'c2-local-stub','dispatch_started',5,$2::text, now() - interval '10 minutes')`,
      [runId, JSON.stringify({ leaseToken: 'crashed-lease', dispatchStartedAt: new Date(Date.now() - 600_000).toISOString(), commState: 'dispatch_started' })],
    )
    const b0 = await budgetRow()
    expect(Number(b0.reserved_cents)).toBe(5)

    const batch = await Promise.all(Array.from({ length: 4 }, () => reapExpiredC2Leases(pools.app, { leaseMs: 60_000 })))
    const mine = batch.flatMap(r => r.reaped).filter(x => x.runId === runId)
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ fromOutcome: 'dispatch_started', toOutcome: 'unknown', costState: 'uncertain' })

    expect((await attemptsFor(runId))[0].outcome).toBe('unknown')
    expect((await reservationRow(runId)).state).toBe('uncertain')
    const b1 = await budgetRow()
    expect(Number(b1.uncertain_cents)).toBe(5)
    expect(Number(b1.reserved_cents)).toBe(0)
    expect(Number(b1.used_cents)).toBe(0) // 未精算のまま used にもしない・0円解放もしない

    const ledger = await ledgerFor(runId)
    expect(ledger.map(l => l.kind).sort()).toEqual(['reserve', 'uncertain']) // release 行が存在しない
    const uRow = ledger.find(l => l.kind === 'uncertain')
    expect(Number(uRow.reserved_delta)).toBe(-5)
    expect(Number(uRow.uncertain_delta)).toBe(5)

    // 通常Workerと定期回収を繰り返し同時実行しても、unknown・uncertain・台帳・イベントは二重化しない
    await Promise.all([
      reapExpiredC2Leases(pools.app, { leaseMs: 60_000 }),
      processC2Run({ pool: pools.app, runId, storageRoot, localStub: { host: '127.0.0.1', port: 1 } }),
    ])
    expect(Number((await budgetRow()).uncertain_cents)).toBe(5)
    expect((await ledgerFor(runId)).map(l => l.kind).sort()).toEqual(['reserve', 'uncertain'])
    const ev = await eventsFor(mine[0].attemptId)
    expect(ev.filter(e => e.comm_state === 'unknown')).toHaveLength(1)
  })

  it('期限切れAttemptへの定期回収Workerと通常Workerの同時実行でも排他・CAS・台帳冪等性が保たれる', async () => {
    const stub = await startC2LocalStub()
    try {
      // (A) send_pending の同時競合
      const sp = await confirmedRun()
      await pools.admin.query(
        `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result, created_at) values ($1,1,'c2-local-stub','send_pending',5,'{}', now() - interval '10 minutes')`,
        [sp.runId],
      )
      await Promise.all([
        processC2Run({ pool: pools.app, runId: sp.runId, storageRoot, leaseMs: 60_000, localStub: { host: '127.0.0.1', port: stub.port } }),
        reapExpiredC2Leases(pools.app, { leaseMs: 60_000 }),
      ])
      expect((await attemptsFor(sp.runId))[0].outcome).toBe('failed_before_dispatch')
      expect((await ledgerFor(sp.runId)).map(l => l.kind).sort()).toEqual(['release', 'reserve'])
      expect((await budgetRow()).reserved_cents).toBe(0)

      // (B) dispatch_started の同時競合（定期回収・通常Worker・複数回収を同時に実行）
      const ds = await confirmedRun()
      await pools.admin.query(
        `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result, created_at) values ($1,1,'c2-local-stub','dispatch_started',5,$2::text, now() - interval '10 minutes')`,
        [ds.runId, JSON.stringify({ leaseToken: 'race-lease', dispatchStartedAt: new Date(Date.now() - 600_000).toISOString() })],
      )
      await Promise.all([
        processC2Run({ pool: pools.app, runId: ds.runId, storageRoot, leaseMs: 60_000, localStub: { host: '127.0.0.1', port: stub.port } }),
        reapExpiredC2Leases(pools.app, { leaseMs: 60_000 }),
        reapExpiredC2Leases(pools.app, { leaseMs: 60_000 }),
      ])
      expect((await attemptsFor(ds.runId))[0].outcome).toBe('unknown')
      expect((await reservationRow(ds.runId)).state).toBe('uncertain')
      expect((await budgetRow()).uncertain_cents).toBe(5)
      expect((await ledgerFor(ds.runId)).map(l => l.kind).sort()).toEqual(['reserve', 'uncertain'])
      const atts = await attemptsFor(ds.runId)
      expect((await eventsFor(atts[0].id)).filter(e => e.comm_state === 'unknown')).toHaveLength(1)
      expect(stub.entries).toHaveLength(0) // いずれの経路でも再送しない
    } finally {
      await stub.close()
    }
  })

  it('inFlight時のTaskは遅延フォローアップをRunごとに1件へ集約し、完了後の実行でもHTTP・予約を変更しない', async () => {
    const stub = await startC2LocalStub()
    let runner
    try {
      const { runId } = await confirmedRun()
      // 生きているWorkerが所有する dispatch_started（lease 60秒）を模擬
      await pools.admin.query(`update siso.runs set status='running' where id=$1`, [runId])
      await pools.admin.query(
        `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result) values ($1,1,'c2-local-stub','dispatch_started',5,$2::text)`,
        [runId, JSON.stringify({ leaseToken: 'owner-token', dispatchStartedAt: new Date().toISOString() })],
      )

      runner = await runGraphileWorker({
        connectionString: ADMIN_DB_URL,
        schema: 'graphile_worker',
        concurrency: 4,
        pollInterval: 100,
        noHandleSignals: true,
        preset: { worker: { completeJobBatchDelay: 0 } },
        taskList: {
          'c2:transfer': createC2TransferTask({
            pool: pools.app, storageRoot, leaseMs: 60_000, timeoutMs: 1000,
            localStub: { host: '127.0.0.1', port: stub.port },
          }),
        },
      })

      // ジョブロックを迂回した5つの手動重複ジョブ（別key）を追加投入
      for (let i = 0; i < 5; i++) {
        await pools.admin.query(
          `select graphile_worker.add_job('c2:transfer', json_build_object('runId', $1::text), job_key => $2, max_attempts => 1)`,
          [runId, `manual-bypass-${runId}-${i}`],
        )
      }

      // すべての即時ジョブが処理され消えるまで待つ
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        const remaining = (await pools.admin.query(
          `select count(*)::int as n from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id=j.task_id
           where t.identifier='c2:transfer' and j.payload->>'runId'=$1 and j.key is distinct from $2`,
          [runId, `c2-transfer-followup:${runId}`],
        )).rows[0].n
        if (Number(remaining) === 0) break
        await sleep(150)
      }
      await sleep(300)

      // フォローアップは6回スケジュールされても jobKey 集約により1行しか存在しない
      const fuCount = (await pools.admin.query(
        `select count(*)::int as n from graphile_worker._private_jobs where key=$1`, [`c2-transfer-followup:${runId}`],
      )).rows[0].n
      expect(Number(fuCount)).toBe(1)
      expect(stub.entries).toHaveLength(0) // どの重複起動もHTTPを送らない
      expect((await attemptsFor(runId))[0].outcome).toBe('dispatch_started')
      expect((await reservationRow(runId)).state).toBe('reserved')

      // オーナーが正常完了（Attempt応答記録＋予約精算＋Run成功の整合した状態）したあとにフォローアップが実行されても何も変更しない
      await withTx(pools.app, tx => transitionCostInTx(tx, { runId, targetCostState: 'settled', chargedCents: 5, reason: 'owner_settled' }))
      await pools.admin.query(`update siso.attempts set outcome='response_received', cost_cents=5 where run_id=$1`, [runId])
      await pools.admin.query(`update siso.runs set status='succeeded', finalized_at=now() where id=$1`, [runId])
      const resBefore = await reservationRow(runId)
      expect(resBefore.state).toBe('settled')
      await pools.admin.query(`update graphile_worker._private_jobs set run_at=now() where key=$1`, [`c2-transfer-followup:${runId}`])

      const deadline2 = Date.now() + 20_000
      while (Date.now() < deadline2) {
        const c = (await pools.admin.query(`select count(*)::int as n from graphile_worker._private_jobs where key=$1`, [`c2-transfer-followup:${runId}`])).rows[0].n
        if (Number(c) === 0) break
        await sleep(150)
      }
      expect(Number((await pools.admin.query(`select count(*)::int as n from graphile_worker._private_jobs where key=$1`, [`c2-transfer-followup:${runId}`])).rows[0].n)).toBe(0)
      expect(stub.entries).toHaveLength(0)
      expect((await runRow(runId)).status).toBe('succeeded')
      expect(await reservationRow(runId)).toEqual(resBefore)
    } finally {
      if (runner) await runner.stop().catch(() => {})
      await stub.close()
    }
  }, 60_000)
})
