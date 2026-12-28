import { afterAll, beforeAll, describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { run as runGraphileWorker } from 'graphile-worker'
import {
  makePools, defaultStorageRoot, seedC2Fixture, ensureC2Budget, resetBudgetCounters,
  makeTestProfileBody, permitRightsInput, actorOf, previewRequestFor, ADMIN_DB_URL,
} from '../helpers.mjs'
import { registerRightsRevision } from '../../src/c2/rights.ts'
import { registerProviderProfileRevision } from '../../src/c2/provider-profile.ts'
import { createC2Preview, confirmC2Preview } from '../../src/c2/preview-service.ts'
import { reserveInTx, transitionCostInTx, appendCostAdjustmentInTx, getReservationForRun } from '../../src/c2/budget-ledger.ts'
import { processC2Run, createC2TransferTask, releaseC2ReservationForCancelledRun } from '../../src/c2/worker.ts'
import { guardedFetchSend } from '../../src/c2/guarded-fetch.ts'
import { startC2LocalStub } from '../../src/c2/local-stub.ts'
import { publicEvaluationManifestSchema } from '@siso-den/shared'
import { buildEvaluationArtifactDetail } from '../../src/evaluation/dto.ts'
import { withTx } from '../../src/c2/tx.ts'

let pools
let storageRoot
let budgetId
const profileKey = `pk-worker-${Date.now().toString(36)}`

beforeAll(async () => {
  pools = makePools()
  storageRoot = defaultStorageRoot()
  budgetId = await ensureC2Budget(pools.admin, 1000)
  const fx0 = await seedC2Fixture(pools.admin, storageRoot)
  await registerProviderProfileRevision(pools.admin, actorOf(fx0, 'owner', fx0.ownerId), makeTestProfileBody(profileKey))
})

afterAll(async () => {
  await pools?.app.end()
  await pools?.admin.end()
})

async function confirmedRun(opts = {}) {
  const fx = await seedC2Fixture(pools.admin, storageRoot, opts)
  await registerRightsRevision(pools.app, actorOf(fx, 'owner', fx.ownerId), permitRightsInput(fx.sourceId))
  await resetBudgetCounters(pools.admin, budgetId, opts.budgetLimit ?? 1000)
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

describe('AI-I6 予算予約・精算・uncertain・後日調整の冪等性（残高正本 siso.budgets）', () => {
  it('reserved->settled の二重実行で used が二重加算されず、settled後の不正な解放も拒否される', async () => {
    const runId = randomUUID()
    const srcId = (await pools.admin.query(`select id from siso.sources limit 1`)).rows[0].id
    const origId = (await pools.admin.query(`select id from siso.original_files where source_id=$1 limit 1`, [srcId])).rows[0].id
    const creatorId = (await pools.admin.query(`select id from siso.auth_user limit 1`)).rows[0].id
    await pools.admin.query(`insert into siso.runs (id, kind, source_id, input_version, original_file_id, status, created_by, budget_id) values ($1, 'ocr_ai_transfer', $2, 1, $3, 'pending', $4, $5)`, [runId, srcId, origId, creatorId, budgetId])

    await resetBudgetCounters(pools.admin, budgetId, 100)
    const r1 = await withTx(pools.app, tx => reserveInTx(tx, { budgetId, runId, estimateCents: 20 }))
    expect(r1.ok).toBe(true)
    // 同じRunの再予約は加算せず既存予約を返す
    const r1dup = await withTx(pools.app, tx => reserveInTx(tx, { budgetId, runId, estimateCents: 20 }))
    expect(r1dup.ok).toBe(true)
    expect(r1dup.reused).toBe(true)
    expect((await budgetRow()).reserved_cents).toBe(20)

    const s1 = await withTx(pools.app, tx => transitionCostInTx(tx, { runId, targetCostState: 'settled', chargedCents: 12 }))
    expect(s1).toMatchObject({ ok: true, duplicate: false })
    const s2 = await withTx(pools.app, tx => transitionCostInTx(tx, { runId, targetCostState: 'settled', chargedCents: 12 }))
    expect(s2).toMatchObject({ ok: true, duplicate: true })
    const b = await budgetRow()
    expect(b.used_cents).toBe(12)
    expect(b.reserved_cents).toBe(0)

    const illegal = await withTx(pools.app, tx => transitionCostInTx(tx, { runId, targetCostState: 'released' }))
    expect(illegal.ok).toBe(false)
    expect((await budgetRow()).used_cents).toBe(12)
    const ledgerCount = (await pools.admin.query(`select count(*)::int as n from siso.budget_ledger_entries where reservation_id=$1`, [r1.reservation.id])).rows[0].n
    expect(ledgerCount).toBe(2) // reserve + settle の2行のみ
  })

  it('reserved->uncertain は予約額を0円化せず uncertain へ移し、後日確定の adjust 追記は重複適用されない', async () => {
    const { runId } = await confirmedRun({ budgetLimit: 100 })
    const u = await withTx(pools.app, tx => transitionCostInTx(tx, { runId, targetCostState: 'uncertain', reason: 'test_timeout' }))
    expect(u).toMatchObject({ ok: true, state: 'uncertain' })
    let b = await budgetRow()
    expect(b.uncertain_cents).toBe(5)
    expect(b.reserved_cents).toBe(0)
    expect(b.used_cents).toBe(0)

    // uncertain から直接実費2セントへ調整（同じ adjustmentId を2回呼ぶ）
    const aId = `adj-${randomUUID()}`
    const adj1 = await withTx(pools.app, tx => appendCostAdjustmentInTx(tx, { runId, confirmedCostCents: 2, adjustmentId: aId }))
    const adj2 = await withTx(pools.app, tx => appendCostAdjustmentInTx(tx, { runId, confirmedCostCents: 2, adjustmentId: aId }))
    expect(adj1).toMatchObject({ ok: true, duplicate: false })
    expect(adj2).toMatchObject({ ok: true, duplicate: true })
    b = await budgetRow()
    expect(b.uncertain_cents).toBe(0)
    expect(b.used_cents).toBe(2)

    // 暫定settled(2)の後に確定値7・その後の訂正6を別adjustmentIdで追記しても二重反映されない
    await withTx(pools.app, tx => appendCostAdjustmentInTx(tx, { runId, confirmedCostCents: 7, adjustmentId: `${aId}-2` }))
    await withTx(pools.app, tx => appendCostAdjustmentInTx(tx, { runId, confirmedCostCents: 7, adjustmentId: `${aId}-2` }))
    await withTx(pools.app, tx => appendCostAdjustmentInTx(tx, { runId, confirmedCostCents: 6, adjustmentId: `${aId}-3` }))
    b = await budgetRow()
    expect(b.used_cents).toBe(6)
  })
})

describe('Worker・Guarded Fetch・ローカルstub統合（実HTTPは127.0.0.1 stubのみ）', () => {
  it('一気通貫で送信し、Previewと同一bodyの受信・Usage精算・既存互換Artifact確定・原典/raw/ALTO不変を満たす', async () => {
    const stub = await startC2LocalStub()
    try {
      const { fx, runId, previewId } = await confirmedRun()
      const rawBefore = (await pools.admin.query(`select body, md5(body::text) as m from siso.artifacts where id=$1`, [fx.rawId])).rows[0]
      const altoBefore = (await pools.admin.query(`select body, md5(body::text) as m from siso.artifacts where id=$1`, [fx.altoId])).rows[0]

      const r = await processC2Run({ pool: pools.app, runId, storageRoot, localStub: { host: '127.0.0.1', port: stub.port } })
      expect(r.httpSent).toBe(true)
      expect(r.confirmedArtifact).toBe(true)
      expect(stub.entries).toHaveLength(1)
      expect(stub.entries[0].dummyBearerOnly).toBe(true)

      // 送信された実HTTP bodyのハッシュが Preview 固定の requestBodySha256 と一致
      const att = (await pools.admin.query(`select id, outcome, cost_cents, usage_units, result from siso.attempts where run_id=$1`, [runId])).rows[0]
      expect(att.outcome).toBe('response_received')
      const meta = JSON.parse(att.result)
      expect(meta.requestBodySha256).toBe(stub.entries[0].bodySha256)
      expect(meta.previewId).toBe(previewId)
      expect(meta).not.toHaveProperty('authorization')

      // 精算: cost 0.0023 USD -> 1セント、reserved は0へ戻り used のみ+1、uncertain は0
      const b = await budgetRow()
      expect(b.reserved_cents).toBe(0)
      expect(b.used_cents).toBe(1)
      expect(b.uncertain_cents).toBe(0)

      // Artifact は既存の公開DTOスキーマと詳細DTO組立をそのまま通り、Evidence・秘密を含まない
      const art = (await pools.admin.query(`select * from siso.artifacts where id=$1`, [r.artifactId])).rows[0]
      expect(art.kind).toBe('ocr_evaluation')
      expect(publicEvaluationManifestSchema.safeParse(art.body.manifest).success).toBe(true)
      const detail = buildEvaluationArtifactDetail({
        artifact: { ...art, createdAt: art.created_at, outputVersion: art.output_version, runId: art.run_id, sourceId: art.source_id },
        body: art.body, reviews: [], viewerId: fx.actorId,
      })
      expect(detail.coverage.evaluated).toBe(1)
      expect(detail.manifest.ocrRunId).toBe(fx.ocrRunId)
      expect(JSON.stringify(art.body)).not.toContain('rights-evidence')
      expect(JSON.stringify(art.body)).not.toContain('C2_DUMMY_BEARER')

      const run = (await pools.admin.query(`select status from siso.runs where id=$1`, [runId])).rows[0]
      expect(run.status).toBe('succeeded')
      const evSeq = (await pools.admin.query(`select comm_state, cost_state from siso.attempt_transfer_events where attempt_id=$1 order by event_seq`, [att.id])).rows
      expect(evSeq.map(e => e.comm_state)).toContain('dispatch_started')
      expect(evSeq.map(e => e.comm_state)).toContain('response_received')

      // 原典OCR raw/ALTOは一切上書きされていない
      expect((await pools.admin.query(`select md5(body::text) as m from siso.artifacts where id=$1`, [fx.rawId])).rows[0].m).toBe(rawBefore.m)
      expect((await pools.admin.query(`select md5(body::text) as m from siso.artifacts where id=$1`, [fx.altoId])).rows[0].m).toBe(altoBefore.m)
    } finally {
      await stub.close()
    }
  })

  it('Provider応答 model がProfile期待値と異なる場合、費用は記録するが成果Artifactを確定せず自動切替もしない', async () => {
    const stub = await startC2LocalStub({ responseModel: 'unapproved-model-x' })
    try {
      const { runId } = await confirmedRun()
      const r = await processC2Run({ pool: pools.app, runId, storageRoot, localStub: { host: '127.0.0.1', port: stub.port } })
      expect(r.httpSent).toBe(true)
      expect(r.confirmedArtifact).toBe(false)
      expect(r.failReason).toBe('response_model_mismatch')
      expect(stub.entries).toHaveLength(1)
      expect((await pools.admin.query(`select count(*)::int as n from siso.artifacts where run_id=$1`, [runId])).rows[0].n).toBe(0)
      expect((await pools.admin.query(`select status, result from siso.runs where id=$1`, [runId])).rows[0].status).toBe('failed')
      expect(JSON.parse((await pools.admin.query(`select result from siso.runs where id=$1`, [runId])).rows[0].result).failureCode).toBe('response_model_mismatch')
      const b = await budgetRow()
      expect(b.used_cents).toBe(1) // 発生した費用は隠さず計上
      expect(b.reserved_cents).toBe(0)
    } finally {
      await stub.close()
    }
  })

  it('到達・課金不明（timeout）は unknown・uncertain 保守確保となり、0円解放や自動再送を行わない', async () => {
    const stub = await startC2LocalStub({ behavior: { mode: 'delay', delayMs: 3000 } })
    try {
      const { runId } = await confirmedRun()
      const r = await processC2Run({ pool: pools.app, runId, storageRoot, timeoutMs: 250, localStub: { host: '127.0.0.1', port: stub.port } })
      expect(r.commState).toBe('unknown')
      expect(r.costState).toBe('uncertain')
      expect(stub.entries).toHaveLength(1)
      const b = await budgetRow()
      expect(b.uncertain_cents).toBe(5)
      expect(b.reserved_cents).toBe(0)
      expect(b.used_cents).toBe(0)
      expect((await pools.admin.query(`select outcome from siso.attempts where run_id=$1`, [runId])).rows[0].outcome).toBe('unknown')
      const run = (await pools.admin.query(`select status, result from siso.runs where id=$1`, [runId])).rows[0]
      expect(run.status).toBe('failed')
      expect(JSON.parse(run.result).failureCode).toBe('transfer_unknown')

      // 直後に同じRunへWorkerが再度呼ばれても再送しない
      const r2 = await processC2Run({ pool: pools.app, runId, storageRoot, timeoutMs: 250, localStub: { host: '127.0.0.1', port: stub.port } })
      expect(r2.httpSent).toBe(false)
      expect(stub.entries).toHaveLength(1)
    } finally {
      await stub.close()
    }
  })

  it('lease期間内の dispatch_started / send_pending を並行Workerが誤回収せず、lease失効後のみ unknown へ回収する', async () => {
    const stub = await startC2LocalStub()
    try {
      const { runId } = await confirmedRun()
      // 生きているWorkerが dispatch_started をcommit済みの状態を模擬
      await pools.admin.query(
        `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result) values ($1,1,'test','dispatch_started',5,$2::text)`,
        [runId, JSON.stringify({ dispatchStartedAt: new Date().toISOString(), leaseToken: 'live-token' })],
      )
      const inflight = await processC2Run({ pool: pools.app, runId, storageRoot, leaseMs: 60_000, localStub: { host: '127.0.0.1', port: stub.port } })
      expect(inflight.inFlight).toBe(true)
      expect((await pools.admin.query(`select outcome from siso.attempts where run_id=$1`, [runId])).rows[0].outcome).toBe('dispatch_started')
      expect((await budgetRow()).reserved_cents).toBe(5)
      expect(stub.entries).toHaveLength(0)

      // lease失効（2分前開始へDBを更新）後は unknown + uncertain へ回収され、HTTPは0のまま
      await pools.admin.query(`update siso.attempts set result=(result::jsonb || jsonb_build_object('dispatchStartedAt', (now() - interval '2 minutes')::text))::text where run_id=$1`, [runId])
      const expired = await processC2Run({ pool: pools.app, runId, storageRoot, leaseMs: 60_000, localStub: { host: '127.0.0.1', port: stub.port } })
      expect(expired).toMatchObject({ httpSent: false, commState: 'unknown', costState: 'uncertain', recovered: true })
      expect(stub.entries).toHaveLength(0)
      expect((await budgetRow()).uncertain_cents).toBe(5)

      // send_pending のみ（未送信確定）でlease失効したAttemptは全額返却（released）
      const second = await confirmedRun()
      await pools.admin.query(`insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result, created_at) values ($1,1,'test','send_pending',5,'{}', now() - interval '5 minutes')`, [second.runId])
      const sp = await processC2Run({ pool: pools.app, runId: second.runId, storageRoot, leaseMs: 60_000, localStub: { host: '127.0.0.1', port: stub.port } })
      expect(sp).toMatchObject({ httpSent: false, commState: 'failed_before_dispatch', recovered: true })
      expect((await budgetRow()).uncertain_cents).toBe(0)
      expect((await budgetRow()).reserved_cents).toBe(0)
      expect(stub.entries).toHaveLength(0)
    } finally {
      await stub.close()
    }
  })

  it('送信前Attempt記録のDB commit失敗時は外部HTTP 0件となり予約は全額返却される（C2仕様11-10）', async () => {
    const stub = await startC2LocalStub()
    try {
      const { runId } = await confirmedRun()
      // 対象Runの行だけに限定した WHEN 句でAttempt INSERT失敗を注入（他テスト・他Runに影響しない）
      await pools.admin.query(`create or replace function siso.c2_test_fail_attempt() returns trigger language plpgsql as $$ begin raise exception 'injected_pre_record_db_failure'; end $$`)
      await pools.admin.query(`create trigger c2_test_fail_attempt_trg before insert on siso.attempts for each row when (new.run_id = '${runId}'::uuid) execute function siso.c2_test_fail_attempt()`)
      let r
      try {
        r = await processC2Run({ pool: pools.app, runId, storageRoot, localStub: { host: '127.0.0.1', port: stub.port } })
      } finally {
        await pools.admin.query(`drop trigger if exists c2_test_fail_attempt_trg on siso.attempts`)
        await pools.admin.query(`drop function if exists siso.c2_test_fail_attempt()`)
      }
      expect(r.httpSent).toBe(false)
      expect(r.code).toBe('PRE_DISPATCH_RECORD_COMMIT_FAILED')
      expect(stub.entries).toHaveLength(0)
      const b = await budgetRow()
      expect(b.reserved_cents).toBe(0)
      expect(b.used_cents).toBe(0)
      expect((await getReservationState(runId))).toBe('released')
    } finally {
      await stub.close()
    }
  })

  it('実Provider有効化フラグ・外部IP指定・実キー風トークン・取消済みRunはすべてFail-ClosedでHTTP 0になる', async () => {
    const stub = await startC2LocalStub()
    try {
      // (a) 実Providerフラグを立てても拒否
      const a = await confirmedRun()
      const ra = await processC2Run({ pool: pools.app, runId: a.runId, storageRoot, realProviderFlagOverride: true, localStub: { host: '127.0.0.1', port: stub.port } })
      expect(ra.httpSent).toBe(false)
      expect(ra.code).toBe('real_provider_disabled')

      // (b) ローカルstub未設定（undefined指定ではなく明示null）
      const b = await confirmedRun()
      const rb = await processC2Run({ pool: pools.app, runId: b.runId, storageRoot, localStub: null })
      expect(rb.httpSent).toBe(false)
      expect(rb.code).toBe('local_stub_not_configured')

      // (c) Guarded Fetch へ外部IP / 実キー風トークンを直接与えても拒否
      const c = await confirmedRun()
      const baseOpts = {
        pool: pools.app, runId: c.runId, previewId: c.previewId, method: 'POST', url: 'https://opencode.ai/inference/openai/v1/chat/completions',
        body: '{}', expected: { endpointOrigin: 'https://opencode.ai', endpointPath: '/inference/openai/v1/chat/completions', requestBodySha256: '', modelId: 'm', providerProfileRevisionId: randomUUID(), gatewayId: 'g', finalProviderId: 'f', rightsRevisionIds: [], policyVersion: 'p', previewId: c.previewId, previewDigest: 'd', payloadDigest: 'e', estimatedCostCents: 5 },
        timeoutMs: 1000, policyEval: async () => ({ allowed: true, policyVersion: 'p' }),
      }
      const ext = await guardedFetchSend({ ...baseOpts, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer x' }, apiKey: 'x', localStub: { host: '8.8.8.8', port: 443 } })
      expect(ext).toMatchObject({ ok: false, httpSent: false, code: 'local_stub_only_transport_required' })
      const keyTry = await guardedFetchSend({ ...baseOpts, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-live' }, apiKey: 'sk-live', localStub: { host: '127.0.0.1', port: stub.port } })
      expect(keyTry).toMatchObject({ ok: false, httpSent: false, code: 'non_dummy_credential_forbidden' })

      // (d) 未送信Runの取消は予約を全額解放し、Workerが来てもHTTPを送らない
      const d = await confirmedRun()
      await pools.admin.query(`update siso.runs set status='cancelled', finalized_at=now() where id=$1`, [d.runId])
      await releaseC2ReservationForCancelledRun(pools.app, d.runId)
      const rd = await processC2Run({ pool: pools.app, runId: d.runId, storageRoot, localStub: { host: '127.0.0.1', port: stub.port } })
      expect(rd.httpSent).toBe(false)
      expect(stub.entries).toHaveLength(0)
      expect((await budgetRow()).reserved_cents).toBe(0)
    } finally {
      await stub.close()
    }
  })

  it('リダイレクト応答は追従せず拒否し、追従先への通信は0件になる', async () => {
    const targetStub = await startC2LocalStub()
    const mainStub = await startC2LocalStub({ behavior: { mode: 'redirect', status: 307, location: `${targetStub.url}/other` } })
    try {
      const { runId } = await confirmedRun()
      const r = await processC2Run({ pool: pools.app, runId, storageRoot, localStub: { host: '127.0.0.1', port: mainStub.port } })
      expect(r.httpSent).toBe(true)
      expect(mainStub.entries).toHaveLength(1)
      expect(targetStub.entries).toHaveLength(0) // リダイレクト先には一切接続しない
      expect((await budgetRow()).uncertain_cents).toBe(5)
    } finally {
      await mainStub.close()
      await targetStub.close()
    }
  })

  it('実Graphile Worker（Task c2:transfer）で Confirm からのジョブが実行され完了まで到達する', async () => {
    const stub = await startC2LocalStub()
    let runner
    try {
      // 先行テストが Confirm で積んだ未処理のテストジョブを掃除し、今回のRunのみをこのテスト専用runnerで処理する
      await pools.admin.query(`delete from graphile_worker._private_jobs`)
      runner = await runGraphileWorker({
        connectionString: ADMIN_DB_URL,
        schema: 'graphile_worker',
        concurrency: 1,
        pollInterval: 100,
        noHandleSignals: true,
        preset: { worker: { completeJobBatchDelay: 0 } },
        taskList: {
          'c2:transfer': createC2TransferTask({ pool: pools.app, storageRoot, localStub: { host: '127.0.0.1', port: stub.port } }),
        },
      })
      const { runId } = await confirmedRun()
      const deadline = Date.now() + 45_000
      let status = 'pending'
      while (Date.now() < deadline) {
        status = (await pools.admin.query(`select status from siso.runs where id=$1`, [runId])).rows[0].status
        if (['succeeded', 'failed', 'cancelled'].includes(status)) break
        await new Promise(r => setTimeout(r, 300))
      }
      expect(status).toBe('succeeded')
      expect(stub.entries).toHaveLength(1)
      const jobs = (await pools.admin.query(
        `select count(*)::int as n from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id=j.task_id where t.identifier='c2:transfer' and j.key like 'c2-transfer:%' and j.payload->>'runId'=$1`,
        [runId],
      )).rows[0].n
      expect(jobs).toBe(0) // 完了後のジョブ残存なし
    } finally {
      if (runner) await runner.stop().catch(() => {})
      await stub.close()
    }
  }, 60_000)
})

async function getReservationState(runId) {
  return (await pools.admin.query(`select state from siso.budget_reservations where run_id=$1`, [runId])).rows[0]?.state
}
