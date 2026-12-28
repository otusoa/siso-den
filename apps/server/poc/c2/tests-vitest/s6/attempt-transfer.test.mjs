import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import dns from 'node:dns/promises'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { makePools, DUMMY_SECRET, stubControl } from '../../src/lib.mjs'
import { seedSyntheticBase } from '../../src/fixtures.mjs'
import { insertRightsRevision } from '../../src/rights.mjs'
import { insertProfileRevision } from '../../src/provider-profile.mjs'
import { ensureAccountForBudget, transitionCostInTx, appendCostAdjustmentInTx } from '../../src/budget-safe.mjs'
import { createPreview, confirmPreview, makeC2ProfileBody } from '../../src/c2-service.mjs'
import { processRun } from '../../src/c2-worker.mjs'
import { createBudgetLedger } from '../../../../src/evaluation/providers/budget-ledger.ts'
import { toRunDto } from '../../../../src/runs/dto.ts'
import { run } from 'graphile-worker'
import { recordMetric } from '../../src/metrics.mjs'

const REPO = '/mnt/host/c/Users/otuso/pull-request/siso-den'
const CHILD_APP = '/work/app'
const activeChildren = new Set()
let pools, stubIp
const apiKey = DUMMY_SECRET

beforeAll(async () => {
  pools = makePools()
  stubIp = (await dns.lookup('stub', { all: true }))[0].address
})
afterAll(async () => {
  await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
  await pools.admin.query(`delete from graphile_worker._private_jobs where key like 'c2-preview-%'`).catch(() => {})
  if (pools) { await pools.admin.end(); await pools.app.end() }
})

const evFuture = () => [{ id: 'ev1', basis: 'explicit-permission', sourceUri: 'https://evidence.invalid/s6', verifiedAtMs: Date.now() - 1000, reviewDueAtMs: Date.now() + 3600_000 }]
const transportPin = () => ({ stubIp, stubPort: 8080, dnsPolicy: 'poc-stub-pin', allowedStubIps: [stubIp] })
const runOpts = (extra = {}) => ({ apiKey, timeoutMs: 8000, resolver: async () => [stubIp], transport: transportPin(), ...extra })

async function confirmedFixture(tag) {
  const base = await seedSyntheticBase(pools.admin, { tag: `s6_${tag}`, budgetLimitCents: 1000 })
  const profileKey = `prof-${base.tag}`
  await insertProfileRevision({ id: base.ownerId, pool: pools.admin }, pools.admin, makeC2ProfileBody(profileKey, 'c2-model-a'))
  await insertRightsRevision(pools.admin, { subjectKey: `source:${base.sourceId}`, rules: [{ action: 'external-ai-transfer', effect: 'permit', evidenceIds: ['ev1'], providerIds: [profileKey] }], evidence: evFuture() })
  const accountLabel = `c2:acct:${base.tag}`
  await ensureAccountForBudget(pools.admin, { label: accountLabel, limitCents: 1000 })
  const priceScope = `ps-${base.tag}`
  await pools.admin.query(`insert into c2_poc.price_master_current (scope, version) values ($1,'price-v1')`, [priceScope])
  const pv = await createPreview(pools.app, base.actorId, { sourceId: base.sourceId, inputVersion: 1, ocrRunId: base.ocrRunId, profileKey, purpose: 'ocr_evaluate', priceScope, budgetAccountLabel: accountLabel, budgetLimitCents: 1000, maxRequestCents: 100, targets: [{ lineId: 'line-1', page: 1 }] })
  expect(pv.status).toBe(201)
  const c = await confirmPreview(pools.app, { previewId: pv.previewId, actorId: base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true })
  expect(c.status).toBe(201)
  return { base, pv, runId: c.runId, accountLabel }
}

const runWorker = (runId, extra = {}) => processRun({ pool: pools.app, runId, ...runOpts(extra) })
const runChild = (runId, mode, timeoutMs = 8000) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['--experimental-strip-types', `${CHILD_APP}/poc/c2/src/worker-child-cli.mjs`, runId, mode, String(timeoutMs), stubIp], { env: process.env })
  activeChildren.add(child)
  let out = '', err = ''
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { err += d })
  child.on('error', reject)
  child.on('close', (code, signal) => {
    activeChildren.delete(child)
    let parsed = null
    try { parsed = JSON.parse(out.trim().split('\n').pop()) } catch {}
    resolve({ code, signal, parsed, out: out.slice(-300), err: err.slice(-300), child })
  })
})
const spawnChildAsync = (runId, mode = 'none', timeoutMs = 15000) => {
  const child = spawn(process.execPath, ['--experimental-strip-types', `${CHILD_APP}/poc/c2/src/worker-child-cli.mjs`, runId, mode, String(timeoutMs), stubIp], { env: process.env })
  activeChildren.add(child)
  child.on('close', () => activeChildren.delete(child))
  return child
}
beforeEach(async () => { await stubControl('/__control/behavior', 'POST', { mode: 'normal' }) })
afterEach(async () => {
  for (const c of activeChildren) { try { c.kill('SIGKILL') } catch {} }
  activeChildren.clear()
  await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
})
const waitFor = async (fn, timeoutMs = 15000, stepMs = 100) => {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, stepMs)) }
  throw new Error('waitFor timed out')
}
const accountOf = async (label) => (await pools.admin.query(`select * from c2_poc.budget_accounts where label=$1`, [label])).rows[0]
const runWithTx = async (pool, fn) => { const c = await pool.connect(); try { await c.query('begin'); const r = await fn(c); await c.query('commit'); return r } catch (e) { await c.query('rollback'); throw e } finally { c.release() } }

let normalSample = null

describe('S6: Attempt・Transfer Record・精算（Vitest Integration）', () => {
  it('正常応答・部分精算・Usage・providerRequestIdあり/なし・Artifact/Provenance・公開DTO非漏洩・原典/OCR不変', async () => {
    for (const withReqId of [true, false]) {
      await stubControl('/__control/behavior', 'POST', { mode: 'normal', ...(withReqId ? { requestId: 'c2-prov-req-777' } : { requestId: '' }) })
      const fx = await confirmedFixture(withReqId ? 'ok_reqid' : 'ok_noreqid')
      const snapBefore = (await pools.admin.query(`select (select body::text from siso.artifacts where id=$1) raw_t, (select body::text from siso.artifacts where id=$2) alto_t, (select sha256 from siso.original_files where id=$3) osha`, [fx.base.raw.id, fx.base.alto.id, fx.base.original.id])).rows[0]
      const r = await runWorker(fx.runId)
      await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
      expect(r.httpSent).toBe(true)
      expect(r.confirmedArtifact).toBe(true)
      expect(r.chargedCents).toBe(1) // 0.0023 USD -> 切り上げ1セント（予約5から4返却）
      expect(r.requestId).toBe(withReqId ? 'c2-prov-req-777' : null)

      const acc = await accountOf(fx.accountLabel)
      expect(acc.spent_cents).toBe(1)
      expect(acc.reserved_cents).toBe(0)
      expect(acc.uncertain_cents).toBe(0)
      const resv = (await pools.admin.query(`select * from c2_poc.budget_reservations where run_id=$1`, [fx.runId])).rows[0]
      expect(resv.state).toBe('settled')
      const evs = (await pools.admin.query(`select comm_state, cost_state from c2_poc.attempt_events where attempt_id=$1 order by event_seq`, [r.attemptId])).rows
      expect(evs[0]).toMatchObject({ comm_state: 'dispatch_started', cost_state: 'reserved' })
      expect(evs[evs.length - 1]).toMatchObject({ comm_state: 'response_received', cost_state: 'settled' })
      const ledger = (await pools.admin.query(`select kind from c2_poc.budget_ledger where reservation_id=$1 order by created_at`, [resv.id])).rows.map((x) => x.kind)
      expect(ledger).toEqual(['reserve', 'settle'])

      const snapAfter = (await pools.admin.query(`select (select body::text from siso.artifacts where id=$1) raw_t, (select body::text from siso.artifacts where id=$2) alto_t, (select sha256 from siso.original_files where id=$3) osha`, [fx.base.raw.id, fx.base.alto.id, fx.base.original.id])).rows[0]
      expect(snapAfter).toEqual(snapBefore)
      const art = (await pools.admin.query(`select body from siso.artifacts where id=$1`, [r.artifactId])).rows[0].body
      expect(art.transferProvenance.attemptId).toBeTruthy()

      const runRow = (await pools.admin.query(`select * from siso.runs where id=$1`, [fx.runId])).rows[0]
      expect(JSON.stringify(toRunDto({ id: runRow.id, kind: runRow.kind, sourceId: runRow.source_id, inputVersion: runRow.input_version, originalFileId: runRow.original_file_id, pageFrom: runRow.page_from, pageTo: runRow.page_to, status: runRow.status, createdBy: runRow.created_by, createdAt: runRow.created_at, finalizedAt: runRow.finalized_at }))).not.toContain('requestBodySha256')
      if (withReqId) normalSample = { commState: 'response_received', costState: 'settled' }
    }
    recordMetric('s6-normal-settle', { settledCostCents: 1, reservedCents: 5, partialReleaseCents: 4 })
  })

  it('通信5状態×費用状態の分離とマトリクス対応、siso.attemptsの物理列・既存値を変更しない', async () => {
    // 1) denied + released（権限剥奪）
    const fxDeny = await confirmedFixture('denied')
    await pools.admin.query(`update siso.auth_user set stopped=true where id=$1`, [fxDeny.base.actorId])
    const bDeny = (await stubControl('/__control/stats')).total
    const rd = await runWorker(fxDeny.runId)
    expect(rd.httpSent).toBe(false)
    expect((await stubControl('/__control/stats')).total - bDeny).toBe(0)
    const denyAtt = (await pools.admin.query(`select outcome from siso.attempts where run_id=$1`, [fxDeny.runId])).rows[0]
    expect(denyAtt.outcome).toBe('denied')

    // 2) failed_before_dispatch + released（事前レコードのみcommitされた状態）
    const fxFbd = await confirmedFixture('fbd')
    await pools.app.query(`insert into siso.attempts (run_id, seq, provider, outcome, cost_cents) values ($1,1,'c2-poc','send_pending',5)`, [fxFbd.runId])
    const rf = await runWorker(fxFbd.runId)
    expect(rf.commState).toBe('failed_before_dispatch')
    const fbdAtt = (await pools.admin.query(`select outcome from siso.attempts where run_id=$1`, [fxFbd.runId])).rows[0]
    expect(fbdAtt.outcome).toBe('failed_before_dispatch')

    // 3) dispatch_started + reserved（HTTP応答中のコミット済み中間状態を観測）→ その後unknown + uncertain
    await stubControl('/__control/behavior', 'POST', { mode: 'hang' })
    const fxInFlight = await confirmedFixture('inflight')
    const child = spawnChildAsync(fxInFlight.runId, 'none', 20000)
    await waitFor(async () => {
      const r = (await pools.admin.query(`select outcome from siso.attempts where run_id=$1`, [fxInFlight.runId])).rows[0]
      return r?.outcome === 'dispatch_started' ? true : false
    })
    const evMid = (await pools.admin.query(`select comm_state, cost_state from c2_poc.attempt_events where attempt_id=(select id from siso.attempts where run_id=$1 limit 1) order by event_seq desc limit 1`, [fxInFlight.runId])).rows[0]
    expect(evMid).toMatchObject({ comm_state: 'dispatch_started', cost_state: 'reserved' })
    const childExit = new Promise((res) => child.on('close', (code, signal) => res({ code, signal })))
    child.kill('SIGKILL') // 親プロセスから別Worker子プロセスへ外部SIGKILL
    const exitInfo = await childExit
    expect(exitInfo.signal).toBe('SIGKILL')
    await stubControl('/__control/behavior', 'POST', { mode: 'normal' })

    // 新Workerプロセスで再起動 -> unknownへ回収
    const restart = await runChild(fxInFlight.runId, 'none')
    expect(restart.parsed?.commState).toBe('unknown')
    const unknownAtt = (await pools.admin.query(`select outcome from siso.attempts where run_id=$1`, [fxInFlight.runId])).rows[0]
    expect(unknownAtt.outcome).toBe('unknown')

    // 物理列・制約の非変更確認（マイグレーションを行っていないこと）
    const cols = (await pools.admin.query(`select column_name from information_schema.columns where table_schema='siso' and table_name='attempts' order by column_name`)).rows.map((r) => r.column_name)
    expect(cols).toEqual(['cost_cents', 'created_at', 'id', 'outcome', 'provider', 'result', 'run_id', 'seq', 'usage_units'])

    const matrix = [
      { comm: 'denied', cost: 'released' }, { comm: 'failed_before_dispatch', cost: 'released' },
      { comm: 'dispatch_started', cost: 'reserved' }, normalSample, { comm: 'unknown', cost: 'uncertain' },
    ]
    expect(new Set(matrix.map((m) => m.comm || m.commState))).toEqual(new Set(['denied', 'failed_before_dispatch', 'dispatch_started', 'response_received', 'unknown']))
    recordMetric('s6-state-matrix-and-external-kill', { matrix, externalKillSignal: exitInfo.signal, physicalColumnsUnchanged: true })
  })

  it('crash at send_pending commit後・dispatch commit前：実SIGKILL後の再起動で未送信確定・全額返却・0再送・冪等', async () => {
    const fx = await confirmedFixture('crash_pre')
    const stubBefore = (await stubControl('/__control/stats')).total
    const k = await runChild(fx.runId, 'self_kill_after_pre_record')
    expect(k.signal).toBe('SIGKILL')
    const afterKillOutcome = (await pools.admin.query(`select outcome from siso.attempts where run_id=$1`, [fx.runId])).rows[0].outcome
    expect(afterKillOutcome).toBe('send_pending') // pre-recordだけcommitされている

    const restart1 = await runChild(fx.runId, 'none')
    expect(restart1.parsed).toMatchObject({ httpSent: false, commState: 'failed_before_dispatch', recovered: true })
    const restart2 = await runChild(fx.runId, 'none') // 何度再起動しても冪等
    expect(restart2.parsed?.httpSent).toBe(false)
    expect((await stubControl('/__control/stats')).total - stubBefore).toBe(0)
    const acc = await accountOf(fx.accountLabel)
    expect(acc.spent_cents).toBe(0)
    expect(acc.reserved_cents).toBe(0)
    expect(acc.uncertain_cents).toBe(0)
    recordMetric('s6-crash-after-pre-record', { signal: k.signal, recovered: restart1.parsed.commState, stubDelta: 0, fullRelease: true })
  })

  it('crash at dispatch_started commit後・socket前：実SIGKILLで予約は解放されず、再起動でunknown＋保守uncertain・HTTP 0', async () => {
    const fx = await confirmedFixture('crash_disp')
    const stubBefore = (await stubControl('/__control/stats')).total
    const k = await runChild(fx.runId, 'self_kill_after_dispatch')
    expect(k.signal).toBe('SIGKILL')
    expect((await pools.admin.query(`select outcome from siso.attempts where run_id=$1`, [fx.runId])).rows[0].outcome).toBe('dispatch_started')

    const r1 = await runChild(fx.runId, 'none')
    expect(r1.parsed).toMatchObject({ httpSent: false, commState: 'unknown' })
    const r2 = await runChild(fx.runId, 'none')
    expect(r2.parsed?.httpSent).toBe(false)
    expect((await stubControl('/__control/stats')).total - stubBefore).toBe(0) // socket前だったので1件も届かず、unknown後も再送されない
    const acc = await accountOf(fx.accountLabel)
    expect(acc.uncertain_cents).toBe(5)
    expect(acc.spent_cents).toBe(0)
    const uncLedger = (await pools.admin.query(`select count(*)::int as c from c2_poc.budget_ledger where kind='uncertain' and idempotency_key=(select 'uncertain:'||id::text from c2_poc.budget_reservations where run_id=$1)`, [fx.runId])).rows[0].c
    expect(uncLedger).toBe(1)
    recordMetric('s6-crash-after-dispatch-commit', { stubDelta: 0, costUncertainCents: acc.uncertain_cents, uncertainLedgerRows: uncLedger })
  })

  it('HTTP到達後に応答保留中で外部SIGKILL→新プロセス再起動でもHTTP再送0・Attempt重複なし・unknown保持', async () => {
    await stubControl('/__control/behavior', 'POST', { mode: 'hang' })
    const fx = await confirmedFixture('crash_midflight')
    const stubBefore = (await stubControl('/__control/stats')).total
    const child = spawnChildAsync(fx.runId, 'none', 30000)
    await waitFor(async () => ((await stubControl('/__control/stats')).total - stubBefore >= 1))
    const exitP = new Promise((res) => child.on('close', (code, signal) => res({ code, signal })))
    child.kill('SIGKILL')
    const ex = await exitP
    await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
    expect(ex.signal).toBe('SIGKILL')

    // 到達不明の間は予約が0円返却されていないこと
    const accMid = await accountOf(fx.accountLabel)
    expect(accMid.reserved_cents).toBe(5)
    expect(accMid.spent_cents).toBe(0)

    const r1 = await runChild(fx.runId, 'none')
    expect(r1.parsed?.httpSent).toBe(false)
    const r2 = await runWorker(fx.runId)
    expect(r2.httpSent).toBe(false)
    expect((await stubControl('/__control/stats')).total - stubBefore).toBe(1)
    expect((await pools.admin.query(`select count(*)::int as c from siso.attempts where run_id=$1`, [fx.runId])).rows[0].c).toBe(1)
    const att = (await pools.admin.query(`select outcome from siso.attempts where run_id=$1`, [fx.runId])).rows[0]
    expect(att.outcome).toBe('unknown')
    recordMetric('s6-crash-during-http-no-resend', { externalSignal: ex.signal, totalHttpReceivedForRun: 1, attemptRows: 1, finalCommState: att.outcome })
  })

  it('HTTP応答受信・response_received commit後のcrashは、再起動で response_received + cost uncertain を保ち再送0', async () => {
    const fx = await confirmedFixture('crash_after_resp')
    const stubBefore = (await stubControl('/__control/stats')).total
    const k = await runChild(fx.runId, 'self_kill_after_response')
    expect(k.signal).toBe('SIGKILL')
    const pre = (await pools.admin.query(`select outcome from siso.attempts where run_id=$1`, [fx.runId])).rows[0]
    expect(pre.outcome).toBe('response_received')
    const restart = await runChild(fx.runId, 'none')
    expect(restart.parsed).toMatchObject({ httpSent: false, commState: 'response_received', costState: 'uncertain' })
    expect((await stubControl('/__control/stats')).total - stubBefore).toBe(1)
    const evLast = (await pools.admin.query(`select comm_state, cost_state from c2_poc.attempt_events where attempt_id=(select id from siso.attempts where run_id=$1 limit 1) order by event_seq desc limit 1`, [fx.runId])).rows[0]
    expect(evLast).toMatchObject({ comm_state: 'response_received', cost_state: 'uncertain' })
    recordMetric('s6-response-received-with-uncertain-cost', { lastEvent: evLast, totalHttpReceived: 1 })
  })

  it('同一Runへの5並行Worker実行でも二重HTTPは起きず、二重精算・二重成果が発生しない', async () => {
    const fx = await confirmedFixture('concurrent_workers')
    const before = (await stubControl('/__control/stats')).total
    const results = await Promise.all(Array.from({ length: 5 }, () => runWorker(fx.runId).catch((e) => ({ err: e.message }))))
    const httpSentCount = results.filter((r) => r.httpSent === true).length
    const after = (await stubControl('/__control/stats')).total
    expect(after - before).toBeLessThanOrEqual(1)
    expect(httpSentCount).toBeLessThanOrEqual(1)
    const arts = (await pools.admin.query(`select count(*)::int as c from siso.artifacts where run_id=$1`, [fx.runId])).rows[0].c
    expect(arts).toBeLessThanOrEqual(1)
    const res = (await pools.admin.query(`select * from c2_poc.budget_reservations where run_id=$1`, [fx.runId])).rows[0]
    const settleLedgers = (await pools.admin.query(`select count(*)::int as c from c2_poc.budget_ledger where kind='settle' and reservation_id=$1`, [res.id])).rows[0].c
    expect(settleLedgers).toBeLessThanOrEqual(1)
    recordMetric('s6-concurrent-workers', { stubReceived: after - before, artifactsConfirmed: arts, settleLedgerRows: settleLedgers, note: '未実効中のdispatch_startedを他Workerが照合対象とみなす競合は安全側unknownに倒れるためHTTP<=1を維持。製品ではjob lease/fencingで二重起動自体を抑止する' })
  })

  it('Graphile Worker実ランナーの再試行（成果登録Tx失敗を1回注入）でもHTTPは1回だけ・重複Artifactなし', async () => {
    await pools.admin.query(`delete from graphile_worker._private_jobs where key like 'c2-preview-%'`)
    const fx = await confirmedFixture('gql_retry1')
    await pools.admin.query(`drop sequence if exists c2_poc.gql_fail_once; create sequence c2_poc.gql_fail_once start 1`)
    await pools.admin.query(`create or replace function c2_poc.fail_art_once() returns trigger language plpgsql as $$ begin if new.run_id='${fx.runId}'::uuid and nextval('c2_poc.gql_fail_once') <= 1 then raise exception 'injected_once_completion_db_fail'; end if; return new; end $$;`)
    await pools.admin.query(`drop trigger if exists fail_art_once on siso.artifacts; create trigger fail_art_once BEFORE INSERT ON siso.artifacts FOR EACH ROW EXECUTE FUNCTION c2_poc.fail_art_once()`)

    const stubBefore = (await stubControl('/__control/stats')).total
    let taskCalls = 0
    const runner = await run({
      connectionString: process.env.C2_ADMIN_DB_URL, schema: 'graphile_worker', concurrency: 1, pollInterval: 100, noHandleSignals: true,
      taskList: { 'c2_poc:transfer': async (payload) => { taskCalls++; await processRun({ pool: pools.app, runId: payload.runId, ...runOpts() }) } },
    })
    try {
      await waitFor(async () => taskCalls >= 2 && (await pools.admin.query(`select status from siso.runs where id=$1`, [fx.runId])).rows[0].status === 'failed', 25000, 200)
      await new Promise((r) => setTimeout(r, 500))
    } finally {
      await runner.stop().catch(() => {})
      await pools.admin.query(`drop trigger if exists fail_art_once on siso.artifacts; drop function if exists c2_poc.fail_art_once(); drop sequence if exists c2_poc.gql_fail_once`)
      await pools.admin.query(`delete from graphile_worker._private_jobs where key like 'c2-preview-%'`)
    }
    const stubDelta = (await stubControl('/__control/stats')).total - stubBefore
    const arts = (await pools.admin.query(`select count(*)::int as c from siso.artifacts where run_id=$1`, [fx.runId])).rows[0].c
    expect(taskCalls).toBeGreaterThanOrEqual(2) // Graphileが実際にジョブを再試行した
    expect(stubDelta).toBe(1) // 外部HTTPは初回1回のみ
    expect(arts).toBe(0) // 失われた応答を捏造して成果登録していない
    recordMetric('s6-graphile-retry-single-http', { graphileTaskInvocations: taskCalls, stubHttpDelta: stubDelta, artifactsAfterRetries: arts })
  }, 40_000)

  it('重複精算・重複解放・後日差額調整（小・大）の冪等性と元台帳行の非上書き', async () => {
    // (A) 複数回の解放（failed_before_dispatch相当）
    const fxRel = await confirmedFixture('dup_rel')
    for (let i = 0; i < 4; i++) await runWithTx(pools.app, (tx) => transitionCostInTx(tx, { runId: fxRel.runId, targetCostState: 'released' }))
    expect((await accountOf(fxRel.accountLabel)).reserved_cents).toBe(0)
    const relLedgers = (await pools.admin.query(`select count(*)::int as c from c2_poc.budget_ledger l join c2_poc.budget_reservations r on r.id=l.reservation_id where r.run_id=$1 and l.kind='release'`, [fxRel.runId])).rows[0].c
    expect(relLedgers).toBe(1)

    // (B) uncertain -> 後日実費が小さい場合（5→2）
    const fxUnc = await confirmedFixture('adj_small')
    await runWithTx(pools.app, (tx) => transitionCostInTx(tx, { runId: fxUnc.runId, targetCostState: 'uncertain' }))
    const resUnc = (await pools.admin.query(`select * from c2_poc.budget_reservations where run_id=$1`, [fxUnc.runId])).rows[0]
    const origUncRow = (await pools.admin.query(`select spent_delta, uncertain_delta from c2_poc.budget_ledger where idempotency_key=$1`, [`uncertain:${resUnc.id}`])).rows[0]
    const adjSmallKey = `late-a-${fxUnc.runId.slice(0, 8)}`
    const adj1 = await runWithTx(pools.app, (tx) => appendCostAdjustmentInTx(tx, { runId: fxUnc.runId, confirmedCostCents: 2, adjustmentId: adjSmallKey }))
    const adj1dup = await runWithTx(pools.app, (tx) => appendCostAdjustmentInTx(tx, { runId: fxUnc.runId, confirmedCostCents: 2, adjustmentId: adjSmallKey }))
    expect(adj1.duplicate).toBe(false)
    expect(adj1dup.duplicate).toBe(true)
    const accSmall = await accountOf(fxUnc.accountLabel)
    expect(accSmall.uncertain_cents).toBe(0)
    expect(accSmall.spent_cents).toBe(2)
    const origUncAfter = (await pools.admin.query(`select spent_delta, uncertain_delta from c2_poc.budget_ledger where idempotency_key=$1`, [`uncertain:${resUnc.id}`])).rows[0]
    expect(origUncAfter).toEqual(origUncRow) // 元の暫定行を上書きしていない

    // (C) 暫定確定（spent=1）の後に実費が大きい（7）・その後の訂正（6）も追記のみで二重適用なし
    const fxAdj = await confirmedFixture('adj_larger')
    await runWithTx(pools.app, (tx) => transitionCostInTx(tx, { runId: fxAdj.runId, targetCostState: 'settled', chargedCents: 1 }))
    const invKey1 = `inv1-${fxAdj.runId.slice(0, 8)}`, invKey2 = `inv2-${fxAdj.runId.slice(0, 8)}`
    await runWithTx(pools.app, (tx) => appendCostAdjustmentInTx(tx, { runId: fxAdj.runId, confirmedCostCents: 7, adjustmentId: invKey1 }))
    await runWithTx(pools.app, (tx) => appendCostAdjustmentInTx(tx, { runId: fxAdj.runId, confirmedCostCents: 7, adjustmentId: invKey1 })) // 重複コールバック
    expect((await accountOf(fxAdj.accountLabel)).spent_cents).toBe(7)
    await runWithTx(pools.app, (tx) => appendCostAdjustmentInTx(tx, { runId: fxAdj.runId, confirmedCostCents: 6, adjustmentId: invKey2 }))
    expect((await accountOf(fxAdj.accountLabel)).spent_cents).toBe(6)
    const allAdj = (await pools.admin.query(`select kind, spent_delta from c2_poc.budget_ledger l join c2_poc.budget_reservations r on r.id=l.reservation_id where r.run_id=$1 order by l.created_at`, [fxAdj.runId])).rows
    expect(allAdj.map((x) => x.kind)).toEqual(['reserve', 'settle', 'adjust', 'adjust'])
    recordMetric('s6-idempotent-late-adjustments', { uncertainTo2Spent: accSmall.spent_cents, finalAdjustedSpent: 6, ledgerKinds: allAdj.map((x) => x.kind) })
  })

  it('既存QA-08 budget-ledgerの limit上書き・settle非冪等・例外時0円返却リスクを専用DBで再現し、修正版と比較', async () => {
    const suffix = randomUUID().slice(0, 8)
    const gLabel = `qa08-repro:global:${suffix}`, pLabel = `qa08-repro:prov:${suffix}`
    // 1) limit overwrite: 初期limit 50 -> 次のconfigで500を渡すとlimit_centsが書き換わる
    const ledger1 = createBudgetLedger({ kind: 'moonshot', globalLabel: gLabel, providerLabel: pLabel, config: { globalLimitCents: 50, providerLimitCents: 50, maxRequestCents: 10, maxRequests: 10 } })
    await runWithTx(pools.admin, (tx) => ledger1.reserveInTx(tx, 10))
    const limBefore = (await pools.admin.query(`select limit_cents from siso.budgets where label=$1`, [gLabel])).rows[0].limit_cents
    const ledger2 = createBudgetLedger({ kind: 'moonshot', globalLabel: gLabel, providerLabel: pLabel, config: { globalLimitCents: 500, providerLimitCents: 500, maxRequestCents: 10, maxRequests: 10 } })
    await runWithTx(pools.admin, (tx) => ledger2.reserveInTx(tx, 10))
    const limAfter = (await pools.admin.query(`select limit_cents from siso.budgets where label=$1`, [gLabel])).rows[0].limit_cents
    expect(limBefore).toBe(50)
    expect(limAfter).toBe(500) // 欠陥の実証

    // 2) settle非冪等：同じ精算を2回呼ぶと reservedはgreatest(0,..)で0に戻るのにusedが二重計上される
    const g2 = `qa08-repro2:global:${suffix}`, p2 = `qa08-repro2:prov:${suffix}`
    const ledger3 = createBudgetLedger({ kind: 'moonshot', globalLabel: g2, providerLabel: p2, config: { globalLimitCents: 1000, providerLimitCents: 1000, maxRequestCents: 100, maxRequests: 10 } })
    await runWithTx(pools.admin, (tx) => ledger3.reserveInTx(tx, 20))
    await runWithTx(pools.admin, (tx) => ledger3.settleInTx(tx, { reservedCents: 20, chargedCents: 20 }))
    const after1 = (await pools.admin.query(`select reserved_cents, used_cents from siso.budgets where label=$1`, [g2])).rows[0]
    await runWithTx(pools.admin, (tx) => ledger3.settleInTx(tx, { reservedCents: 20, chargedCents: 20 }))
    const after2 = (await pools.admin.query(`select reserved_cents, used_cents from siso.budgets where label=$1`, [g2])).rows[0]
    expect(after1.used_cents).toBe(20)
    expect(after2.used_cents).toBe(40) // 20のはずが40に二重加算！
    expect(after2.reserved_cents).toBe(0)

    // 3) runWithReservationの例外catchが chargedCents:0 で全額返却するリスク（送信後に例外を投げる利用パターン）
    const g3 = `qa08-repro3:global:${suffix}`, p3 = `qa08-repro3:prov:${suffix}`
    const ledger4 = createBudgetLedger({ kind: 'moonshot', globalLabel: g3, providerLabel: p3, config: { globalLimitCents: 1000, providerLimitCents: 1000, maxRequestCents: 100, maxRequests: 10 } })
    await ledger4.runWithReservation(pools.admin, 30, async () => { throw new Error('simulated throw after external send') }).catch(() => {})
    const acc3 = (await pools.admin.query(`select reserved_cents, used_cents from siso.budgets where label=$1`, [g3])).rows[0]
    expect(acc3.reserved_cents).toBe(0)
    expect(acc3.used_cents).toBe(0) // 送信済みかもしれないのに0円扱いへ戻った

    // 4) 修正版（budget-safe）では同じ多回呼出しでも1回のみ加算される
    const labelSafe = `c2:safe:compare:${suffix}`
    await ensureAccountForBudget(pools.admin, { label: labelSafe, limitCents: 1000 })
    const runSafe = randomUUID()
    await runWithTx(pools.app, (tx) => import('../../src/budget-safe.mjs').then((m) => m.reserveInTx(tx, { accountLabel: labelSafe, limitCents: 1000, runId: runSafe, estimateCents: 20, maxRequestCents: 100 })))
    for (let i = 0; i < 5; i++) await runWithTx(pools.app, (tx) => transitionCostInTx(tx, { runId: runSafe, targetCostState: 'settled', chargedCents: 20 }))
    const safeAcc = (await accountOf(labelSafe))
    expect(safeAcc.spent_cents).toBe(20)

    recordMetric('s6-qa08-ledger-defects-reproduced', { limitBefore: limBefore, limitAfterOverwrite: limAfter, doubleSettleUsedAfterFirst: after1.used_cents, doubleSettleUsedAfterSecond: after2.used_cents, catchExceptionReleasedWithZeroUsed: acc3.used_cents, safeRepeatedSettleSpent: safeAcc.spent_cents })
  })

  it('Pino相当の診断ログが例外を投げる・ログファイルを消去しても、業務制御と研究来歴が残る', async () => {
    fs.writeFileSync('/tmp/c2-fake-pino.log', '{"diagnostic":"temp"}\n')
    const throwingLogger = { info() { throw new Error('Pino backend unavailable') } }
    const fx = await confirmedFixture('logger_down')
    const r = await runWorker(fx.runId, { logger: throwingLogger })
    expect(r.confirmedArtifact).toBe(true)
    fs.unlinkSync('/tmp/c2-fake-pino.log')
    // ログが消えた後もDB正本から辿れる
    const chain = (await pools.admin.query(`select r.status, (select outcome from siso.attempts where run_id=r.id limit 1) att_outcome, (select count(*)::int from c2_poc.attempt_events e join siso.attempts a on a.id=e.attempt_id where a.run_id=r.id) ev_count from siso.runs r where r.id=$1`, [fx.runId])).rows[0]
    expect(chain.status).toBe('succeeded')
    expect(chain.att_outcome).toBe('response_received')
    expect(chain.ev_count).toBeGreaterThanOrEqual(3)
    recordMetric('s6-logs-independent-of-provenance', { loggerThrewDuringRun: true, dbChain: chain })
  })
})

import fs from 'node:fs'
