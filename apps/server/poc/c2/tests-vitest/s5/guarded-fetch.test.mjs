import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import path from 'node:path'
import { makePools, DUMMY_SECRET } from '../../src/lib.mjs'
import { seedSyntheticBase } from '../../src/fixtures.mjs'
import { insertRightsRevision } from '../../src/rights.mjs'
import { insertProfileRevision } from '../../src/provider-profile.mjs'
import { ensureAccountForBudget } from '../../src/budget-safe.mjs'
import { createPreview, confirmPreview, makeC2ProfileBody } from '../../src/c2-service.mjs'
import { guardedFetchSend, validateDnsAnswers, createPinnedLookup, classifyIp } from '../../src/guarded-fetch.mjs'
import { findDirectNetworkUsages } from '../../src/static-check.mjs'
import { recordMetric } from '../../src/metrics.mjs'
import { stubControl } from '../../src/lib.mjs'

let pools, stubIp
const apiKey = DUMMY_SECRET

beforeAll(async () => {
  pools = makePools()
  // Dockerの組み込みDNS（127.0.0.11）でinternal network内のstub名のみ解決。外部DNSへは問い合わせない
  const addrs = await dns.lookup('stub', { all: true, verbatim: true })
  stubIp = addrs[0].address
})

afterAll(async () => {
  await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
  if (pools) { await pools.admin.end(); await pools.app.end() }
})

const evFuture = () => [{ id: 'ev1', basis: 'explicit-permission', sourceUri: 'https://evidence.invalid/s5', verifiedAtMs: Date.now() - 1000, reviewDueAtMs: Date.now() + 3600_000 }]

async function readyRun(tag) {
  const base = await seedSyntheticBase(pools.admin, { tag: `s5_${tag}` })
  const profileKey = `prof-${base.tag}`
  const prof = await insertProfileRevision({ id: base.ownerId, pool: pools.admin }, pools.admin, makeC2ProfileBody(profileKey, 'c2-model-a'))
  assertProf(prof)
  await insertRightsRevision(pools.admin, {
    subjectKey: `source:${base.sourceId}`,
    rules: [{ action: 'external-ai-transfer', effect: 'permit', evidenceIds: ['ev1'], providerIds: [profileKey] }],
    evidence: evFuture(),
  })
  const accountLabel = `c2:acct:${base.tag}`
  await ensureAccountForBudget(pools.admin, { label: accountLabel, limitCents: 1000 })
  const priceScope = `ps-${base.tag}`
  await pools.admin.query(`insert into c2_poc.price_master_current (scope, version) values ($1,'price-v1')`, [priceScope])
  const pv = await createPreview(pools.app, base.actorId, {
    sourceId: base.sourceId, inputVersion: 1, ocrRunId: base.ocrRunId, profileKey, purpose: 'ocr_evaluate', priceScope,
    budgetAccountLabel: accountLabel, budgetLimitCents: 1000, maxRequestCents: 100, targets: [{ lineId: 'line-1', page: 1 }],
  })
  expect(pv.status, `preview ${tag}`).toBe(201)
  const c = await confirmPreview(pools.app, { previewId: pv.previewId, actorId: base.actorId, presentedDigest: pv.previewDigest, consentAccepted: true })
  expect(c.status, `confirm ${tag}`).toBe(201)
  const imm = (await pools.admin.query(`select immutable from c2_poc.previews where id=$1`, [pv.previewId])).rows[0].immutable
  const bodyString = JSON.stringify(JSON.parse(bodyFromDto(imm)))
  // bodyFromDtoは再文字列化だと空白差があるため、AdapterのbuildRequestBodyWithAdapterを正とする
  const { buildRequestBodyWithAdapter } = await import('../../src/c2-service.mjs')
  const exactBody = buildRequestBodyWithAdapter(imm.h4Dto, (await pools.admin.query(`select body from c2_poc.provider_profiles where id=$1`, [imm.providerProfileRevisionId])).rows[0].body)
  expect(imm.requestBodySha256).toBeTruthy()
  const url = `${imm.endpointOrigin}/inference/openai/v1/chat/completions`
  const expected = {
    endpointOrigin: imm.endpointOrigin,
    endpointPath: '/inference/openai/v1/chat/completions',
    requestBodySha256: imm.requestBodySha256,
    modelId: imm.modelId,
    providerProfileRevisionId: imm.providerProfileRevisionId,
    gatewayId: imm.gatewayId,
    finalProviderId: imm.finalProviderId,
    rightsRevisionIds: imm.rightsRevisionIds,
    policyVersion: imm.policyVersion,
    previewId: pv.previewId,
    previewDigest: pv.previewDigest,
    payloadDigest: imm.payloadDigest,
    estimatedCostCents: imm.estimatedCostCents,
  }
  void bodyString
  return { base, pv, c, imm, url, expected, body: exactBody, accountLabel, runId: c.runId }
}
function assertProf(p) { if (!p.ok) throw new Error('profile insert failed') }
function bodyFromDto() { return '{}' }

const baseHeaders = () => ({ Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' })
const transportPin = () => ({ stubIp, stubPort: 8080, dnsPolicy: 'poc-stub-pin', allowedStubIps: [stubIp] })
const resolverToStub = async (host) => (host === 'opencode.ai' ? [stubIp] : ['127.0.0.1'])
const allowPolicy = (pvVersion) => async () => ({ allowed: true, outcomeKind: 'allow', reasons: [], policyVersion: pvVersion })

describe('S5: Guarded Fetch・SSRF/DNS・送信前記録commit（Vitest Integration）', () => {
  it('許可ケースのみstubへ1回到達し、受信body hashがPreview承認値と一致し、lookup pinが検査IPを返す', async () => {
    const fx = await readyRun('allow')
    const before = await stubControl('/__control/stats?localPort=8080')
    const res = await guardedFetchSend({
      pool: pools.app, runId: fx.runId, previewId: fx.pv.previewId, method: 'POST', url: fx.url, headers: baseHeaders(), body: fx.body,
      expected: fx.expected, apiKey, timeoutMs: 10_000, resolver: resolverToStub, transport: transportPin(), policyEval: allowPolicy(fx.imm.policyVersion),
    })
    expect(res.ok).toBe(true)
    expect(res.commState).toBe('response_received')
    expect(res.lookupStats.calls).toBeGreaterThanOrEqual(1)
    expect(res.lookupStats.returned.every((ip) => ip === stubIp)).toBe(true)
    expect(res.requestBodySha256).toBe(fx.imm.requestBodySha256)
    const after = await stubControl('/__control/stats?localPort=8080')
    expect(after.total - before.total).toBe(1)
    const last = after.entries[after.entries.length - 1]
    expect(last.bodySha256).toBe(fx.imm.requestBodySha256)
    const att = (await pools.admin.query(`select outcome from siso.attempts where id=$1`, [res.attemptId])).rows[0]
    expect(att.outcome).toBe('response_received')
    recordMetric('s5-allow-pinned', { fixtureId: `run:${fx.runId}`, bodySha256: last.bodySha256, pinnedIp: res.pinnedIp, lookupCalls: res.lookupStats.calls, receivedDelta: 1 })
  })

  it('URL/scheme/path/userinfo/末尾ドット/非許可port/method/header(CRLF・Host・未知・Bearer)/body/model/Provider変更を全て事前拒否（stub 0件）', async () => {
    const cases = [
      ['http scheme', (f) => ({ url: f.url.replace('https://', 'http://') })],
      ['別origin', (f) => ({ url: f.url.replace('https://opencode.ai', 'https://evil.example.invalid') })],
      ['path不一致', (f) => ({ url: f.url.replace('/chat/completions', '/other') })],
      ['query付きURL', (f) => ({ url: f.url + '?x=1' })],
      ['userinfo付きURL', () => ({ url: 'https://user:pw@opencode.ai/inference/openai/v1/chat/completions' })],
      ['末尾ドットhost', () => ({ url: 'https://opencode.ai./inference/openai/v1/chat/completions' })],
      ['非許可port', () => ({ url: 'https://opencode.ai:8443/inference/openai/v1/chat/completions' })],
      ['HTTP method違い', () => ({ method: 'GET' })],
      ['未知header', () => ({ headers: { ...baseHeaders(), 'X-Evil': '1' } })],
      ['Host偽装header', () => ({ headers: { ...baseHeaders(), Host: 'evil.example' } })],
      ['CRLF header', () => ({ headers: { ...baseHeaders(), 'X-Inject': 'a\r\nX-Bad: 1' } })],
      ['Bearer差し替え', () => ({ headers: { ...baseHeaders(), Authorization: 'Bearer forged-token-value' } })],
      ['SDK組立後body改変', (f) => ({ body: f.body + ' ' })],
      ['Gateway/final変更', (f) => ({ expected: { ...f.expected, finalProviderId: 'other-provider' } })],
    ]
    const details = []
    for (const [name, mut] of cases) {
      const fx = await readyRun(`bad_${name}`)
      const before = (await stubControl('/__control/stats?localPort=8080')).total
      const o = { pool: pools.app, runId: fx.runId, previewId: fx.pv.previewId, method: 'POST', url: fx.url, headers: baseHeaders(), body: fx.body, expected: fx.expected, apiKey, timeoutMs: 3000, resolver: resolverToStub, transport: transportPin(), policyEval: allowPolicy(fx.imm.policyVersion), ...mut(fx) }
      const res = await guardedFetchSend(o)
      const after = (await stubControl('/__control/stats?localPort=8080')).total
      expect(res.ok, name).toBe(false)
      expect(after - before, `${name} のstub受信が0でない`).toBe(0)
      details.push({ name, code: res.code, stubDelta: after - before })
    }
    // body hashを合わせてもmodelフィールド不一致なら弾く多層チェック
    const fx = await readyRun('model_in_body')
    const altered = JSON.stringify({ ...JSON.parse(fx.body), model: 'c2-model-TAMPERED' })
    const { sha256Utf8 } = await import('../../src/canon.mjs')
    const beforeM = (await stubControl('/__control/stats')).total
    const rM = await guardedFetchSend({ pool: pools.app, runId: fx.runId, previewId: fx.pv.previewId, method: 'POST', url: fx.url, headers: baseHeaders(), body: altered, expected: { ...fx.expected, requestBodySha256: sha256Utf8(altered) }, apiKey, resolver: resolverToStub, transport: transportPin(), policyEval: allowPolicy(fx.imm.policyVersion) })
    expect(rM.ok).toBe(false)
    expect(rM.code).toBe('request_model_id_mismatch')
    expect((await stubControl('/__control/stats')).total - beforeM).toBe(0)
    details.push({ name: 'modelフィールド改変(body hash一致でも拒否)', code: rM.code, stubDelta: 0 })
    recordMetric('s5-request-mismatch-rejections', { count: details.length, allStubDeltaZero: true })
    void details
  })

  it('PDP allowでも deny/unknown/exception/policyVersion不一致で禁止HTTPが0件・予約は全額返却', async () => {
    const cases = [
      ['explicit deny', async () => ({ allowed: false, outcomeKind: 'deny', reasons: ['TRANSFER_PROHIBITED'], policyVersion: 'c2-poc-pdp-v1' })],
      ['unknown deny', async () => ({ allowed: false, outcomeKind: 'unknown', reasons: ['TRANSFER_PERMISSION_UNKNOWN'], policyVersion: 'c2-poc-pdp-v1' })],
      ['PDP exception', async () => { throw new Error('injected pdp crash with secret text') }],
      ['policyVersion変更', async () => ({ allowed: true, outcomeKind: 'allow', reasons: [], policyVersion: 'different-policy-v2' })],
    ]
    for (const [name, pe] of cases) {
      const fx = await readyRun(`pdp_${name}`)
      const before = (await stubControl('/__control/stats')).total
      const r = await guardedFetchSend({ pool: pools.app, runId: fx.runId, previewId: fx.pv.previewId, method: 'POST', url: fx.url, headers: baseHeaders(), body: fx.body, expected: fx.expected, apiKey, resolver: resolverToStub, transport: transportPin(), policyEval: pe })
      expect(r.ok, name).toBe(false)
      expect(r.httpSent, name).toBe(false)
      expect((await stubControl('/__control/stats')).total - before, `${name} stub`).toBe(0)
      const att = (await pools.admin.query(`select outcome from siso.attempts where run_id=$1`, [fx.runId])).rows[0]
      expect(att.outcome).toBe('denied')
      const resState = (await pools.admin.query(`select state from c2_poc.budget_reservations where run_id=$1`, [fx.runId])).rows[0].state
      expect(resState).toBe('released')
      const acc = (await pools.admin.query(`select reserved_cents from c2_poc.budget_accounts where label=$1`, [fx.accountLabel])).rows[0]
      expect(acc.reserved_cents).toBe(0)
    }
    recordMetric('s5-pdp-deny-exceptions', { cases: cases.length, stubReceived: 0, reservationReleased: true })
  })

  it('301/302/307/308リダイレクトは追従せず、追従先受信ポート8081の受信件数は0件', async () => {
    const targetBefore = (await stubControl('/__control/stats?localPort=8081')).total
    const results = []
    for (const status of [301, 302, 307, 308]) {
      await stubControl('/__control/behavior', 'POST', { mode: 'redirect', status, location: 'http://stub:8081/v1/chat/completions' })
      const fx = await readyRun(`redir_${status}`)
      const r = await guardedFetchSend({ pool: pools.app, runId: fx.runId, previewId: fx.pv.previewId, method: 'POST', url: fx.url, headers: baseHeaders(), body: fx.body, expected: fx.expected, apiKey, resolver: resolverToStub, transport: transportPin(), policyEval: allowPolicy(fx.imm.policyVersion) })
      expect(r.policyRejection).toBe('redirect_rejected')
      expect(r.statusCode).toBe(status)
      results.push({ status, policyRejection: r.policyRejection })
    }
    await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
    const targetAfter = (await stubControl('/__control/stats?localPort=8081')).total
    expect(targetAfter - targetBefore).toBe(0)
    recordMetric('s5-redirects-not-followed', { cases: results, redirectTargetReceived: 0 })
  })

  it('DNS/SSRF：private/loopback/link-local/ULA/metadata/IPv4-mapped/混合Aレコード/localhostを拒否（実外部DNS不使用）', () => {
    const ips = ['127.0.0.1', '10.1.1.1', '172.16.0.1', '172.31.255.1', '192.168.1.1', '169.254.169.254', '169.254.10.1', '0.0.0.0', '100.64.0.1', '::1', 'fe80::1', 'fc00::1', 'fdff::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:7f00:1']
    for (const ip of ips) {
      expect(classifyIp(ip).forbidden, `${ip} はforbiddenであるべき`).toBe(true)
      const v = validateDnsAnswers('opencode.ai', [ip], 'internet-external')
      expect(v.ok, `${ip} のDNS判定`).toBe(false)
    }
    for (const h of ['localhost', 'x.localhost', 'metadata.google.internal', 'metadata.google.internal.']) {
      expect(validateDnsAnswers(h, ['93.184.216.34'], 'internet-external').ok).toBe(false)
    }
    // 複数Aレコードのうち1つでもprivateなら拒否
    expect(validateDnsAnswers('opencode.ai', ['93.184.216.34', '10.0.0.9'], 'internet-external').ok).toBe(false)
    // URL文字列の数値IP表現はWHATWG URLで127.0.0.1へ正規化されclassifyIpで拒否される
    expect(new URL('https://2130706433/').hostname).toBe('127.0.0.1')
    expect(new URL('https://0x7f000001/').hostname).toBe('127.0.0.1')
    // 正常public IPのみの時はDNSチェック自体は通る
    expect(validateDnsAnswers('opencode.ai', ['93.184.216.34'], 'internet-external').ok).toBe(true)
    recordMetric('s5-ssrf-vectors-rejected', { ipVectors: ips.length, mixedRecordsRejected: true, numericNormalized: true })
  })

  it('Guarded Fetch経由のSSRF解決結果（metadata/private IP）もstub受信0で拒否される', async () => {
    for (const badIps of [['169.254.169.254'], ['127.0.0.1'], ['10.0.0.5']]) {
      const fx = await readyRun('dns_reject')
      const before = (await stubControl('/__control/stats')).total
      const r = await guardedFetchSend({ pool: pools.app, runId: fx.runId, previewId: fx.pv.previewId, method: 'POST', url: fx.url, headers: baseHeaders(), body: fx.body, expected: fx.expected, apiKey, resolver: async () => badIps, transport: { ...transportPin(), dnsPolicy: 'internet-external', allowedStubIps: [] }, policyEval: allowPolicy(fx.imm.policyVersion) })
      expect(r.ok).toBe(false)
      expect((await stubControl('/__control/stats')).total - before).toBe(0)
    }
    recordMetric('s5-dns-injection-denials', { vectors: 3, stubReceived: 0 })
  })

  it('DNS rebinding相当：検査後に解決結果が変わっても接続lookupは検査済みIPへ固定され、再解決しない', async () => {
    // (a) 外部public IP相当の純粋pinning単体（実接続はしない）
    let resolverCalls = 0
    const rebindingResolver = async () => { resolverCalls++; return resolverCalls === 1 ? ['93.184.216.34'] : ['169.254.169.254'] }
    const first = await rebindingResolver('opencode.ai')
    const d = validateDnsAnswers('opencode.ai', first, 'internet-external')
    expect(d.ok).toBe(true)
    const stats = { calls: 0, returned: [] }
    const lk = createPinnedLookup(d.pinnedIp, stats)
    lk('opencode.ai', {}, (_e, ip) => { expect(ip).toBe('93.184.216.34') })
    lk('opencode.ai', { all: true }, (_e, arr) => { expect(arr[0].address).toBe('93.184.216.34') })
    expect(resolverCalls).toBe(1)

    // (b) 実socketでresolverの2回目が127.0.0.1を返す設定でも、pinningによりstubへ到達する（127.0.0.1:8080では接続できない）
    let liveCalls = 0
    const fx = await readyRun('rebinding_live')
    const r = await guardedFetchSend({
      pool: pools.app, runId: fx.runId, previewId: fx.pv.previewId, method: 'POST', url: fx.url, headers: baseHeaders(), body: fx.body, expected: fx.expected, apiKey,
      resolver: async () => { liveCalls++; return liveCalls === 1 ? [stubIp] : ['127.0.0.1'] },
      transport: transportPin(), policyEval: allowPolicy(fx.imm.policyVersion),
    })
    expect(r.ok).toBe(true)
    expect(liveCalls).toBe(1)
    expect(r.pinnedIp).toBe(stubIp)
    recordMetric('s5-dns-rebinding-pinned', { pureResolverCalls: resolverCalls, liveResolverCalls: liveCalls, liveConnectedToStub: true })
  })

  it('timeout・通信中断・到達不明はunknown＋費用uncertain（0円扱いせず保守移動・再送なし）', async () => {
    await stubControl('/__control/behavior', 'POST', { mode: 'hang' })
    const fx = await readyRun('timeout')
    const before = (await stubControl('/__control/stats')).total
    const r = await guardedFetchSend({ pool: pools.app, runId: fx.runId, previewId: fx.pv.previewId, method: 'POST', url: fx.url, headers: baseHeaders(), body: fx.body, expected: fx.expected, apiKey, timeoutMs: 700, resolver: resolverToStub, transport: transportPin(), policyEval: allowPolicy(fx.imm.policyVersion) })
    await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
    expect(r.commState).toBe('unknown')
    expect(r.costState).toBe('uncertain')
    expect((await stubControl('/__control/stats')).total - before).toBe(1) // 1回だけ届き、自動再送されていない
    const acc = (await pools.admin.query(`select spent_cents, reserved_cents, uncertain_cents from c2_poc.budget_accounts where label=$1`, [fx.accountLabel])).rows[0]
    expect(acc.spent_cents).toBe(0)
    expect(acc.uncertain_cents).toBe(5)
    expect(acc.reserved_cents).toBe(0)

    // 接続resetもunknown
    await stubControl('/__control/behavior', 'POST', { mode: 'reset' })
    const fx2 = await readyRun('reset')
    const r2 = await guardedFetchSend({ pool: pools.app, runId: fx2.runId, previewId: fx2.pv.previewId, method: 'POST', url: fx2.url, headers: baseHeaders(), body: fx2.body, expected: fx2.expected, apiKey, timeoutMs: 3000, resolver: resolverToStub, transport: transportPin(), policyEval: allowPolicy(fx2.imm.policyVersion) })
    await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
    expect(r2.commState).toBe('unknown')
    recordMetric('s5-timeout-and-reset-unknown', { timeoutConservativeUncertainCents: acc.uncertain_cents, resetState: r2.commState })
  })

  it('Abortは送信前ならfailed_before_dispatch＋全額返却で0件、送信開始後ならunknown・保守uncertain', async () => {
    // 事前abort（socketを開く前に中断）
    const fxA = await readyRun('abort_before')
    const acBefore = new AbortController(); acBefore.abort()
    const b1 = (await stubControl('/__control/stats')).total
    const rA = await guardedFetchSend({ pool: pools.app, runId: fxA.runId, previewId: fxA.pv.previewId, method: 'POST', url: fxA.url, headers: baseHeaders(), body: fxA.body, expected: fxA.expected, apiKey, signal: acBefore.signal, resolver: resolverToStub, transport: transportPin(), policyEval: allowPolicy(fxA.imm.policyVersion) })
    expect(rA.code).toBe('ABORTED_BEFORE_SEND')
    expect((await stubControl('/__control/stats')).total - b1).toBe(0)
    const resA = (await pools.admin.query(`select state from c2_poc.budget_reservations where run_id=$1`, [fxA.runId])).rows[0]
    expect(resA.state).toBe('released')

    // 送信中abort（stubが応答を遅延している間に外部Abort）
    await stubControl('/__control/behavior', 'POST', { mode: 'delay', delayMs: 3000 })
    const fxB = await readyRun('abort_during')
    const acDuring = new AbortController()
    setTimeout(() => acDuring.abort(), 600)
    const b2 = (await stubControl('/__control/stats')).total
    const rB = await guardedFetchSend({ pool: pools.app, runId: fxB.runId, previewId: fxB.pv.previewId, method: 'POST', url: fxB.url, headers: baseHeaders(), body: fxB.body, expected: fxB.expected, apiKey, signal: acDuring.signal, timeoutMs: 10000, resolver: resolverToStub, transport: transportPin(), policyEval: allowPolicy(fxB.imm.policyVersion) })
    await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
    expect(rB.commState).toBe('unknown')
    expect(rB.costState).toBe('uncertain')
    expect((await stubControl('/__control/stats')).total - b2).toBe(1)
    recordMetric('s5-abort-states', { beforeSocketStubDelta: 0, duringCommState: rB.commState, duringCostState: rB.costState })
  })

  it('送信前記録のDB commitが失敗した場合、ローカルstub受信件数は厳密に0・予約も返却される', async () => {
    const fx = await readyRun('commit_fail')
    await pools.admin.query(`create or replace function c2_poc.fail_attempt_insert() returns trigger language plpgsql as $$ begin if new.run_id = '${fx.runId}'::uuid then raise exception 'injected_attempt_insert_failure'; end if; return new; end $$;`)
    await pools.admin.query(`drop trigger if exists fail_attempt_insert on siso.attempts; create trigger fail_attempt_insert BEFORE INSERT ON siso.attempts FOR EACH ROW EXECUTE FUNCTION c2_poc.fail_attempt_insert()`)
    const before = (await stubControl('/__control/stats')).total
    let r
    try {
      r = await guardedFetchSend({ pool: pools.app, runId: fx.runId, previewId: fx.pv.previewId, method: 'POST', url: fx.url, headers: baseHeaders(), body: fx.body, expected: fx.expected, apiKey, resolver: resolverToStub, transport: transportPin(), policyEval: allowPolicy(fx.imm.policyVersion) })
    } finally {
      await pools.admin.query(`drop trigger if exists fail_attempt_insert on siso.attempts; drop function if exists c2_poc.fail_attempt_insert()`)
    }
    const after = (await stubControl('/__control/stats')).total
    expect(r.httpSent).toBe(false)
    expect(r.code).toBe('PRE_DISPATCH_RECORD_COMMIT_FAILED')
    expect(after - before).toBe(0)
    const attemptsForRun = (await pools.admin.query(`select count(*)::int as c from siso.attempts where run_id=$1`, [fx.runId])).rows[0].c
    expect(attemptsForRun).toBe(0)
    const acc = (await pools.admin.query(`select reserved_cents from c2_poc.budget_accounts where label=$1`, [fx.accountLabel])).rows[0]
    expect(acc.reserved_cents).toBe(0)
    recordMetric('s5-pre-record-commit-failure', { stubDelta: after - before, attemptsPersisted: attemptsForRun, reservationReleased: true })
  })

  it('依存境界AST検査：既存srcではguarded-http以外の直接通信0件、迂回コードのサンプルは検出される', () => {
    const root = '/mnt/host/c/Users/otuso/pull-request/siso-den/apps/server/src'
    const files = []
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) files.push(p) } }
    walk(root)
    const violations = []
    for (const f of files) {
      const hits = findDirectNetworkUsages(fs.readFileSync(f, 'utf8'), f)
      const isGuardedBoundary = f.endsWith('evaluation/providers/guarded-http.ts')
      if (!isGuardedBoundary && hits.length) violations.push({ file: f.replace(root, ''), hits })
    }
    expect(violations).toEqual([])
    const samples = [`fetch('https://example.invalid')`, `globalThis.fetch('https://example.invalid')`, `const c = obj['fetch']; c('https://example.invalid')`, `import axios from 'axios'; axios.post('x')`, `import http from 'node:http'; http.request('x')`]
    for (const s of samples) expect(findDirectNetworkUsages(s).length).toBeGreaterThan(0)
    recordMetric('s5-static-dependency-boundary', { scannedSourceFiles: files.length, unguardedViolations: violations.length, syntheticBypassSamplesDetected: samples.length })
  })
})
