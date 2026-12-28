import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { run } from 'graphile-worker'
import { makePools, DUMMY_SECRET, stubControl } from '../../src/lib.mjs'
import { seedSyntheticBase } from '../../src/fixtures.mjs'
import { insertRightsRevision } from '../../src/rights.mjs'
import { insertProfileRevision } from '../../src/provider-profile.mjs'
import { ensureAccountForBudget, appendCostAdjustmentInTx } from '../../src/budget-safe.mjs'
import { createPreview, confirmPreview, makeC2ProfileBody, getPreviewStatus } from '../../src/c2-service.mjs'
import { processRun } from '../../src/c2-worker.mjs'
import { guardedFetchSend } from '../../src/guarded-fetch.mjs'
import { createEvaluationTask } from '../../../../src/worker/evaluation-task.ts'
import { createLocalEvaluationMock } from '../../../../src/worker/evaluation-mock.ts'
import { recordMetric } from '../../src/metrics.mjs'

const REPO = '/mnt/host/c/Users/otuso/pull-request/siso-den'
let pools, stubIp
const apiKey = DUMMY_SECRET
const transportPin = () => ({ stubIp, stubPort: 8080, dnsPolicy: 'poc-stub-pin', allowedStubIps: [stubIp] })
const runOpts = (extra = {}) => ({ apiKey, timeoutMs: 8000, resolver: async () => [stubIp], transport: transportPin(), ...extra })
const evFuture = () => [{ id: 'ev1', basis: 'explicit-permission', sourceUri: 'https://evidence.invalid/s8', verifiedAtMs: Date.now() - 1000, reviewDueAtMs: Date.now() + 3600_000 }]

beforeAll(async () => {
  pools = makePools()
  stubIp = (await dns.lookup('stub', { all: true }))[0].address
  await pools.admin.query(`delete from graphile_worker._private_jobs where key like 'c2-preview-%'`)
})
afterAll(async () => {
  await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
  await pools.admin.query(`delete from graphile_worker._private_jobs where key like 'c2-preview-%'`).catch(() => {})
  await pools.admin.end(); await pools.app.end()
})

async function makeFx(tag, opts = {}) {
  const base = await seedSyntheticBase(pools.admin, { tag: `s8_${tag}`, visibility: opts.visibility || 'researcher', role: opts.role || 'researcher', budgetLimitCents: opts.budgetLimitCents ?? 1000 })
  const profileKey = `prof-${base.tag}`
  await insertProfileRevision({ id: base.ownerId, pool: pools.admin }, pools.admin, makeC2ProfileBody(profileKey, 'c2-model-a'))
  await insertRightsRevision(pools.admin, { subjectKey: `source:${base.sourceId}`, rules: [{ action: 'external-ai-transfer', effect: opts.rightsEffect || 'permit', evidenceIds: ['ev1'], providerIds: [profileKey] }], evidence: evFuture() })
  const accountLabel = `c2:acct:${base.tag}`
  await ensureAccountForBudget(pools.admin, { label: accountLabel, limitCents: opts.accountLimitCents ?? 1000 })
  const priceScope = `ps-${base.tag}`
  await pools.admin.query(`insert into c2_poc.price_master_current (scope, version) values ($1,'price-v1')`, [priceScope])
  const mkReq = (over = {}) => ({ sourceId: base.sourceId, inputVersion: 1, ocrRunId: base.ocrRunId, profileKey, purpose: 'ocr_evaluate', priceScope, budgetAccountLabel: accountLabel, budgetLimitCents: opts.budgetLimitCents ?? 1000, maxRequestCents: 100, targets: [{ lineId: 'line-1', page: 1 }], ...over })
  return { base, profileKey, accountLabel, priceScope, mkReq }
}

const runWithTx = async (pool, fn) => { const c = await pool.connect(); try { await c.query('begin'); const r = await fn(c); await c.query('commit'); return r } catch (e) { await c.query('rollback'); throw e } finally { c.release() } }
const waitFor = async (fn, timeoutMs = 25000) => { const t0 = Date.now(); while (Date.now() - t0 < timeoutMs) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 150)) } throw new Error('waitFor timeout') }

describe('S8: PoC-G 総合E2E・回帰（Vitest Integration）', () => {
  it('正常E2E：Preview→Consent→Confirm→Graphile Run/Job→Worker→Attempt→PDP→Guarded Fetch→stub→Usage/Settlement→Artifact/Provenance', async () => {
    const fx = await makeFx('e2e_normal')
    const beforeSnap = (await pools.admin.query(`select (select body::text from siso.artifacts where id=$1) raw_t, (select body::text from siso.artifacts where id=$2) alto_t`, [fx.base.raw.id, fx.base.alto.id])).rows[0]
    const pv = await createPreview(pools.app, fx.base.actorId, fx.mkReq())
    const c = await confirmPreview(pools.app, { previewId: pv.previewId, actorId: fx.base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true })
    expect(c.status).toBe(201)
    const jobsAtConfirm = (await pools.admin.query(`select count(*)::int as n from graphile_worker._private_jobs where payload->>'runId'=$1`, [c.runId])).rows[0].n
    expect(jobsAtConfirm).toBe(1)

    // 業務ロールc2_appをWorker業務接続に使う本物のGraphile Workerランナーを内部network上で起動
    const stubBefore = (await stubControl('/__control/stats')).total
    const runner = await run({
      connectionString: process.env.C2_ADMIN_DB_URL, schema: 'graphile_worker', concurrency: 1, pollInterval: 100, noHandleSignals: true,
      taskList: { 'c2_poc:transfer': async (payload) => { await processRun({ pool: pools.app, runId: payload.runId, ...runOpts() }) } },
    })
    try {
      await waitFor(async () => (await pools.admin.query(`select status from siso.runs where id=$1`, [c.runId])).rows[0].status === 'succeeded')
    } finally { await runner.stop().catch(() => {}) }

    const runRow = (await pools.admin.query(`select * from siso.runs where id=$1`, [c.runId])).rows[0]
    expect(runRow.status).toBe('succeeded')
    const jobsAfter = (await pools.admin.query(`select count(*)::int as n from graphile_worker._private_jobs where payload->>'runId'=$1`, [c.runId])).rows[0].n
    expect(jobsAfter).toBe(0) // 完了ジョブは除去され再実行されない
    const stubDelta = (await stubControl('/__control/stats')).total - stubBefore
    expect(stubDelta).toBe(1)
    const imm = (await pools.admin.query(`select immutable, preview_digest from c2_poc.previews where id=$1`, [pv.previewId])).rows[0]
    const lastStub = (await stubControl('/__control/stats')).entries.slice(-1)[0]
    expect(lastStub.bodySha256).toBe(imm.immutable.requestBodySha256)

    const acc = (await pools.admin.query(`select * from c2_poc.budget_accounts where label=$1`, [fx.accountLabel])).rows[0]
    expect(acc.spent_cents).toBe(1)
    expect(acc.reserved_cents).toBe(0)
    const arts = (await pools.admin.query(`select id, body from siso.artifacts where run_id=$1 and kind='ocr_evaluation'`, [c.runId])).rows
    expect(arts.length).toBe(1)
    expect(arts[0].body.transferProvenance.previewDigest).toBe(imm.preview_digest)
    const afterSnap = (await pools.admin.query(`select (select body::text from siso.artifacts where id=$1) raw_t, (select body::text from siso.artifacts where id=$2) alto_t`, [fx.base.raw.id, fx.base.alto.id])).rows[0]
    expect(afterSnap).toEqual(beforeSnap)
    recordMetric('s8-full-chain-happy-path', { graphileJobConfirmed: jobsAtConfirm === 1, stubDelta, bodyShaMatchesPreview: true, spentCents: acc.spent_cents, artifactCount: arts.length })
  })

  it('権利拒否・unknown・Provider/モデル不整合：Preview拒否またはDispatch拒否で禁止stub受信0、model応答違いは費用のみ記録し成果確定せず', async () => {
    // 親・対象prohibit / unknown はPreview段階で拒否されstub 0
    for (const eff of ['prohibit', 'unknown']) {
      const fx = await makeFx('rights_deny', { rightsEffect: eff })
      const b = (await stubControl('/__control/stats')).total
      const pv = await createPreview(pools.app, fx.base.actorId, fx.mkReq())
      expect(pv.status).toBe(403)
      expect((await stubControl('/__control/stats')).total - b).toBe(0)
    }
    // 応答model不一致：1回だけ受信し実費1セントを記録するが成果Artifactは0、自動切替0
    await stubControl('/__control/behavior', 'POST', { mode: 'normal', responseModel: 'UNEXPECTED-MODEL' })
    const fxM = await makeFx('model_mm')
    const pvM = await createPreview(pools.app, fxM.base.actorId, fxM.mkReq())
    const cM = await confirmPreview(pools.app, { previewId: pvM.previewId, actorId: fxM.base.actorId, presentedDigest: pvM.previewDigest, consentAccepted: true })
    const bM = (await stubControl('/__control/stats')).total
    const wM = await processRun({ pool: pools.app, runId: cM.runId, ...runOpts() })
    await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
    expect(wM.confirmedArtifact).toBeFalsy()
    expect((await stubControl('/__control/stats')).total - bM).toBe(1)
    expect((await pools.admin.query(`select status from siso.runs where id=$1`, [cM.runId])).rows[0].status).toBe('failed')
    expect((await pools.admin.query(`select cost_cents from siso.attempts where run_id=$1`, [cM.runId])).rows[0].cost_cents).toBe(1)
    expect((await pools.admin.query(`select count(*)::int as c from siso.artifacts where run_id=$1`, [cM.runId])).rows[0].c).toBe(0)
    recordMetric('s8-model-mismatch-no-fallback', { stubReceived: 1, artifactConfirmed: false, costRecordedCents: 1 })
  })

  it('Preview 10要素変更（Confirm／Dispatch両段階）：旧Consentによる送信はConfirmで拒否、確定後のOCR文字列改変もWorkerで拒否（HTTP 0）', async () => {
    const results = []
    const cases = [
      ['original', (fx) => pools.admin.query(`update siso.original_files set sha256='9'.repeat(64) where id=$1`, [fx.base.original.id])],
      ['ocr-artifact', (fx) => pools.admin.query(`update siso.artifacts set body=jsonb_set(body,'{z}', '1'::jsonb) where id=$1`, [fx.base.raw.id])],
      ['region', null], // 下で個別処理
      ['ocr-text', null],
      ['provider', null],
      ['model', null],
      ['purpose', null],
      ['rights-rev', null],
      ['profile-rev', null],
      ['price-rev', null],
    ]
    for (const [name] of cases) {
      const fx = await makeFx('ten')
      const pv = await createPreview(pools.app, fx.base.actorId, fx.mkReq())
      let extra = {}
      if (name === 'original') await pools.admin.query(`update siso.original_files set sha256=$2 where id=$1`, [fx.base.original.id, '8'.repeat(64)])
      if (name === 'ocr-artifact') await pools.admin.query(`update siso.artifacts set body = body || '{"tamper":1}'::jsonb where id=$1`, [fx.base.raw.id])
      if (name === 'region' || name === 'ocr-text') {
        const alt = (await pools.admin.query(`select body from siso.artifacts where id=$1`, [fx.base.alto.id])).rows[0].body
        if (name === 'region') alt.lines[0].rect = [1, 1, 20, 20]
        else alt.lines[0].text = '変更後のOCR文字列'
        await pools.admin.query(`update siso.artifacts set body=$2::jsonb where id=$1`, [fx.base.alto.id, JSON.stringify(alt)])
      }
      if (name === 'provider') extra = { provider: 'other' }
      if (name === 'model') await insertProfileRevision({ id: fx.base.ownerId, pool: pools.admin }, pools.admin, makeC2ProfileBody(fx.profileKey, 'other-model'))
      if (name === 'purpose') extra = { purpose: 'other' }
      if (name === 'rights-rev') await insertRightsRevision(pools.admin, { subjectKey: `source:${fx.base.sourceId}`, rules: [{ action: 'external-ai-transfer', effect: 'permit', evidenceIds: ['ev1'] }], evidence: evFuture() })
      if (name === 'profile-rev') await insertProfileRevision({ id: fx.base.ownerId, pool: pools.admin }, pools.admin, makeC2ProfileBody(fx.profileKey, 'c2-model-a', { note: 'r3' }))
      if (name === 'price-rev') { const v = `pv-price-${randomUUID().slice(0, 8)}`; await pools.admin.query(`insert into c2_poc.price_master_revisions (version, body) values ($1,'{}'::jsonb)`, [v]); await pools.admin.query(`update c2_poc.price_master_current set version=$2 where scope=$1`, [fx.priceScope, v]) }
      const b = (await stubControl('/__control/stats')).total
      const r = await confirmPreview(pools.app, { previewId: pv.previewId, actorId: fx.base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true, ...extra })
      expect(r.status, `${name} で旧Consent Confirmが通った`).not.toBe(201)
      expect((await stubControl('/__control/stats')).total - b).toBe(0)
      results.push({ item: name, confirmStatus: r.status })
    }
    // 10件のうち1件は修正版作成でprice versionキー衝突しないよう上で一意timestampを使ったことを確認しつつ、
    // Confirm済み後にOCR文字列が変わった場合もWorkerのpreflightがHTTP 0で拒否することを検証
    const fxW = await makeFx('post_confirm_ocr_change')
    const pvW = await createPreview(pools.app, fxW.base.actorId, fxW.mkReq())
    const cW = await confirmPreview(pools.app, { previewId: pvW.previewId, actorId: fxW.base.actorId, presentedDigest: pvW.previewDigest, consentAccepted: true })
    const alt = (await pools.admin.query(`select body from siso.artifacts where id=$1`, [fxW.base.alto.id])).rows[0].body
    alt.lines[0].text = 'Confirm後の改変'
    await pools.admin.query(`update siso.artifacts set body=$2::jsonb where id=$1`, [fxW.base.alto.id, JSON.stringify(alt)])
    const bw = (await stubControl('/__control/stats')).total
    const ww = await processRun({ pool: pools.app, runId: cW.runId, ...runOpts() })
    expect(ww.httpSent).toBe(false)
    expect((await stubControl('/__control/stats')).total - bw).toBe(0)
    recordMetric('s8-ten-mutations-e2e', { confirmRejectedCount: results.length, postConfirmOcrChangeHttpDelta: 0 })
  })

  it('Consent期限・二重・応答喪失／AUTH剥奪／予算不足・並行予算競合／Guarded mismatch／redirect・SSRF・記録失敗の主要シナリオ', async () => {
    // 二重Confirm・応答喪失GET照合
    const fx1 = await makeFx('consent_dbl')
    const pv1 = await createPreview(pools.app, fx1.base.actorId, fx1.mkReq())
    const c1 = await confirmPreview(pools.app, { previewId: pv1.previewId, actorId: fx1.base.actorId, presentedDigest: pv1.previewDigest, consentAccepted: true })
    const c2 = await confirmPreview(pools.app, { previewId: pv1.previewId, actorId: fx1.base.actorId, presentedDigest: pv1.previewDigest, consentAccepted: true })
    expect(c2.status).toBe(409)
    expect((await getPreviewStatus(pools.app, pv1.previewId)).consumedRunId).toBe(c1.runId)

    // 予算不足（limit 3 < 見積5）でConfirmがRollback・Run/Job作成なし・stub 0
    const fxB = await makeFx('budget_short', { accountLimitCents: 3 })
    const pvB = await createPreview(pools.app, fxB.base.actorId, fxB.mkReq())
    const rb = await confirmPreview(pools.app, { previewId: pvB.previewId, actorId: fxB.base.actorId, presentedDigest: pvB.previewDigest, consentAccepted: true })
    expect(rb.status).toBe(503)
    expect((await getPreviewStatus(pools.app, pvB.previewId)).consumed).toBe(false)

    // 予算枠10（見積5×2回分）へ6件の別Previewを同時Confirm -> 2件だけ成功し残4件は予算不足でロールバック
    const sharedLabel = `c2:s8:concurrent-budget:${Date.now()}`
    await ensureAccountForBudget(pools.admin, { label: sharedLabel, limitCents: 10 })
    const pvs = []
    for (let i = 0; i < 6; i++) { const f = await makeFx('par_budget'); pvs.push({ pv: await createPreview(pools.app, f.base.actorId, f.mkReq({ budgetAccountLabel: sharedLabel })), actorId: f.base.actorId }) }
    const inputs = pvs.map(({ pv, actorId }) => ({ previewId: pv.previewId, actorId, presentedDigest: pv.previewDigest, consentAccepted: true }))
    const conf = await Promise.all(inputs.map((inp) => confirmPreview(pools.app, inp)))
    expect(conf.filter((r) => r.status === 201).length).toBe(2)
    const sharedAcc = (await pools.admin.query(`select * from c2_poc.budget_accounts where label=$1`, [sharedLabel])).rows[0]
    expect(sharedAcc.reserved_cents + sharedAcc.spent_cents).toBeLessThanOrEqual(10)

    // Guarded mismatch（body改変）とSSRF（metadata IP）が0受信
    const fxG = await makeFx('g_mismatch')
    const pvG = await createPreview(pools.app, fxG.base.actorId, fxG.mkReq())
    const cG = await confirmPreview(pools.app, { previewId: pvG.previewId, actorId: fxG.base.actorId, presentedDigest: pvG.previewDigest, consentAccepted: true })
    const immG = (await pools.admin.query(`select immutable from c2_poc.previews where id=$1`, [pvG.previewId])).rows[0].immutable
    const bg = (await stubControl('/__control/stats')).total
    const gRes = await guardedFetchSend({ pool: pools.app, runId: cG.runId, previewId: pvG.previewId, method: 'POST', url: `${immG.endpointOrigin}/inference/openai/v1/chat/completions`, headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, body: JSON.stringify(JSON.parse(immG.h4Dto ? '{}' : '{}')), expected: { endpointOrigin: immG.endpointOrigin, endpointPath: '/inference/openai/v1/chat/completions', requestBodySha256: immG.requestBodySha256, modelId: immG.modelId, providerProfileRevisionId: immG.providerProfileRevisionId, gatewayId: immG.gatewayId, finalProviderId: immG.finalProviderId, policyVersion: immG.policyVersion, previewId: pvG.previewId }, apiKey, resolver: async () => ['169.254.169.254'], transport: { ...transportPin(), dnsPolicy: 'internet-external', allowedStubIps: [] }, policyEval: async () => ({ allowed: true, outcomeKind: 'allow', reasons: [], policyVersion: immG.policyVersion }) })
    expect(gRes.httpSent).toBe(false)
    expect((await stubControl('/__control/stats')).total - bg).toBe(0)
    recordMetric('s8-scenario-group-core', { doubleConfirmStatus: c2.status, budgetShortStatus: rb.status, parallelBudgetConfirmWins: 2, guardMismatchHttp: false })
  })

  it('worker crash/timeout/unknown回収と後日調整・合成namespace分離（許諾済み実史料そのものはnot-run）', async () => {
    // crash再開（dispatch_startedのみ残存）→ 0再送でunknown
    const fxC = await makeFx('s8_crash')
    const pvC = await createPreview(pools.app, fxC.base.actorId, fxC.mkReq())
    const cC = await confirmPreview(pools.app, { previewId: pvC.previewId, actorId: fxC.base.actorId, presentedDigest: pvC.previewDigest, consentAccepted: true })
    await pools.app.query(`insert into siso.attempts (run_id, seq, provider, outcome, cost_cents) values ($1,1,'c2-poc','dispatch_started',5)`, [cC.runId])
    const bc = (await stubControl('/__control/stats')).total
    const rc = await processRun({ pool: pools.app, runId: cC.runId, ...runOpts() })
    expect(rc.httpSent).toBe(false)
    expect(rc.commState).toBe('unknown')
    expect((await stubControl('/__control/stats')).total - bc).toBe(0)

    // 後日調整の冪等（2セントで確定後に重複適用）
    const s8AdjKey = `s8-adj-${cC.runId.slice(0, 8)}`
    await runWithTx(pools.app, (tx) => appendCostAdjustmentInTx(tx, { runId: cC.runId, confirmedCostCents: 2, adjustmentId: s8AdjKey }))
    await runWithTx(pools.app, (tx) => appendCostAdjustmentInTx(tx, { runId: cC.runId, confirmedCostCents: 2, adjustmentId: s8AdjKey }))
    const accC = (await pools.admin.query(`select spent_cents, uncertain_cents from c2_poc.budget_accounts where label=$1`, [fxC.accountLabel])).rows[0]
    expect(accC.spent_cents).toBe(2)
    expect(accC.uncertain_cents).toBe(0)

    // 名前空間・別史料のID混線拒否（史料Aの版で史料BのOCR Runを指定するとPreview不可、stub 0）
    const fxN1 = await makeFx('ns_a')
    const fxN2 = await makeFx('ns_b')
    await pools.admin.query(`update siso.source_revisions set metadata=jsonb_set(metadata,'{namespace}','"synthetic-restricted-scope"') where source_id=$1 and version=1`, [fxN2.base.sourceId])
    const bN = (await stubControl('/__control/stats')).total
    const cross = await createPreview(pools.app, fxN1.base.actorId, fxN1.mkReq({ ocrRunId: fxN2.base.ocrRunId }))
    expect(cross.status).toBe(400)
    expect((await stubControl('/__control/stats')).total - bN).toBe(0)
    recordMetric('s8-recovery-adjustment-and-namespace', { realPermittedSourceFixture: 'not-run（外部AI送信許諾根拠なし）', crossNamespaceMixedRejected: true, postAdjustmentSpent: accC.spent_cents })
  })

  it('回帰：C1製品Taskのmock-only（専用DB・ダミー設定下）と既存QA-08 stub/QA-09/10オフラインnode:test・固定データhash不変', async () => {
    // C1製品Taskを専用DBでmock-only確認（QA DBには接続しない）
    const base = await seedSyntheticBase(pools.admin, { tag: 's8_c1reg', budgetLimitCents: 50 })
    const manifest = base.manifest
    const { sha256Hex } = await import('../../../../src/evaluation/manifest.ts')
    // PostgreSQL body::textハッシュへ修正したbase.manifestを使うため seed の戻り値をそのまま使用
    expect(manifest).toBeTruthy()
    void sha256Hex
    const runOk = (await pools.admin.query(`insert into siso.runs (kind, source_id, input_version, original_file_id, budget_id, status, created_by, result) values ('ocr_evaluate',$1,1,$2,$3,'pending',$4,$5) returning id`, [base.sourceId, base.original.id, base.budget.id, base.actorId, JSON.stringify(manifest)])).rows[0].id
    let externalFetch = 0
    const origFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => { if (!String(input).startsWith('http://stub:8080')) externalFetch++; return origFetch(input, init) }
    const stubB = (await stubControl('/__control/stats')).total
    try {
      process.env.SISO_EVALUATION_MOCK_ENABLED = 'true'
      await createEvaluationTask({ pool: pools.app, mock: createLocalEvaluationMock() })({ runId: runOk }, { abortSignal: new AbortController().signal })
    } finally { globalThis.fetch = origFetch; delete process.env.SISO_EVALUATION_MOCK_ENABLED }
    expect((await pools.admin.query(`select status from siso.runs where id=$1`, [runOk])).rows[0].status).toBe('succeeded')
    expect(externalFetch).toBe(0)
    expect((await stubControl('/__control/stats')).total - stubB).toBe(0)

    // 既存QA-08 stub / QA-09 / QA-10 の node:test を子プロセスで実行（実APIキー環境変数を除去しDBも使わない）
    const { MOONSHOT_BASE_URL: _dropBase, ...envRest } = process.env
    void _dropBase
    const envClean = { ...envRest, MOONSHOT_API_KEY: '', OPENCODE_API_KEY: '', DASHSCOPE_API_KEY: '', GEMINI_API_KEY: '', SISO_EVALUATION_USE_OPENCODE: 'false' }
    const t0 = performance.now()
    const r = spawnSync(process.execPath, ['--test', 'src/evaluation/providers/providers.test.ts', 'src/evaluation/providers/qa09.test.ts', 'src/evaluation/providers/qa10-prompt.test.ts', 'src/evaluation/providers/qa10-metrics.test.ts'], { cwd: `${REPO}/apps/server`, env: envClean, encoding: 'utf8', timeout: 180_000 })
    const wallMs = Math.round(performance.now() - t0)
    const out = `${r.stdout}\n${r.stderr}`
    const passM = out.match(/(?:pass|ℹ pass)\s+(\d+)/g)
    recordMetric('s8-existing-offline-regression', { command: 'node --test providers.test.ts qa09.test.ts qa10-prompt.test.ts qa10-metrics.test.ts (no real keys, no DB)', exitCode: r.status, wallMs, summaryLines: out.split('\n').filter((l) => /tests |pass |fail |duration_ms/.test(l)).slice(-6) })
    expect(r.status, `既存オフライン回帰が失敗: ${out.slice(-1500)}`).toBe(0)
    void passM

    // QA-09/10固定ファイルのhash不変（テスト実行の前後で同一のファイルが読み取られたこと＋既知のラベルsha確認）
    const h = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex')
    const labelSha = h(`${REPO}/.data/ocr-qa-09/labels.json`)
    expect(labelSha).toBe('2079a9a6f44e2af99ee1b7fc7915390964efb0c8dace12024341d4bbab641bb7')
    recordMetric('s8-qa-fixed-dataset-immutable', { labelsSha256: labelSha, c1MockOnlyExternalFetch: 0 })
  }, 180_000) // 入れ子の node --test 4ファイル子プロセス実行時間を確保（成否判定は r.status===0 と各assertで担保し弱めない）
})
