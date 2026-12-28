import assert from 'node:assert/strict'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { readEvidence, saveEvidence, runNamedTests, stubControl, makePools, DUMMY_SECRET } from '../src/lib.mjs'
import { insertProfileRevision, publicProfileDto, evaluateProviderProfile, checkReportedModel } from '../src/provider-profile.mjs'
import { seedSyntheticBase, TINY_PNG_BASE64 } from '../src/fixtures.mjs'
import { createOpenAICompatibleAdapter } from '../../../src/evaluation/providers/openai-compatible.ts'
import { usdToReservedCents } from '../../../src/evaluation/providers/common.ts'

const s2 = readEvidence('S2')
assert.equal(s2.verdict, 'pass')
const pools = makePools()
const admin = pools.admin
const base = await seedSyntheticBase(admin, { tag: 's3_profile' })
const ownerActor = { id: base.ownerId, pool: admin }
const researcherActor = { id: base.actorId, pool: admin }
const nowMs = 2_000_000

const retentionZero = { inference: 'zero', monitoring: 'zero', abuse: 'zero', cacheFiles: 'none' }
const PROFILE_KEY = `profile-kimi-via-opencode-${randomUUID().slice(0, 8)}`
const makeBody = (revNote) => ({
  profileKey: PROFILE_KEY,
  note: revNote,
  route: 'gateway',
  gateway: { id: 'opencode-gateway', operator: 'OpenCode', origin: 'https://opencode.ai', verified: true, reviewDueAtMs: 10_000_000, retention: retentionZero, trainingPolicy: 'not-used', zdrSupported: true, zdrEnabled: true, processingRegions: ['us', 'jp'], evidenceUrls: ['https://docs.example.invalid/opencode/terms'], verifiedBy: 'owner', verifiedAtMs: 1_000_000 },
  finalProvider: { id: 'moonshot-ai', organization: 'Moonshot AI', origin: 'https://api.moonshot.ai', verified: true, reviewDueAtMs: 10_000_000, retention: { inference: 'zero', monitoring: 'limited', abuse: 'zero', cacheFiles: 'none' }, trainingPolicy: 'not-used', zdrSupported: true, zdrEnabled: true, processingRegions: ['jp', 'sg'], evidenceUrls: ['https://platform.example.invalid/terms'], verifiedBy: 'owner', verifiedAtMs: 1_000_000 },
  endpointOrigin: 'https://opencode.ai',
  apiType: 'openai-chat-completions',
  modelId: 'c2-model-a',
  expectedModelVersion: 'catalog-rev-2026-12-01',
  allowedPurposes: ['ocr_evaluate'],
  allowedDataClassifications: ['normal'],
  unverifiedFields: [],
  reviewDueAtMs: 9_000_000,
  evidenceRefs: [{ id: 'ev-contract-1', uri: 'https://docs.example.invalid/contract-1' }],
  secretRef: 'env:OPENCODE_API_KEY', // 参照名のみ（値は保存しない）
})

const b1 = makeBody('rev1-baseline')
const rev1 = await insertProfileRevision(ownerActor, admin, b1)
assert.equal(rev1.ok, true)
assert.equal(rev1.digestStableAcrossJsonb, true)

// 基準req：Gateway経由の場合はendpointOriginはGatewayの接続先 origin（実接続先）を指す。requirements上route整合をテストで分ける
const reqFor = (over = {}) => ({ endpointOrigin: 'https://opencode.ai', apiType: 'openai-chat-completions', modelId: 'c2-model-a', purpose: 'ocr_evaluate', dataClassification: 'normal', requireZdr: true, requiredRegions: ['jp'], ...over })

const cases = []
cases.push({ name: 'C2-PoC-09：Rights/Provider Profile登録はownerのみ可能でresearcherは拒否される', run: async () => {
  const denied = await insertProfileRevision(researcherActor, admin, { ...makeBody('by-researcher') })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'OWNER_ONLY_OPERATION')
  return { researcherInsertAllowed: denied.ok, code: denied.code }
} })

cases.push({ name: 'Profile Rev.1はGateway＋最終Provider双方が適格でallow、content digestはjsonb往復でも一致', run: async () => {
  const d = evaluateProviderProfile(rev1.row, reqFor(), nowMs)
  assert.equal(d.allowed, true, JSON.stringify(d))
  return { decision: d, dto: publicProfileDto(rev1.row), digestStable: rev1.digestStableAcrossJsonb }
} })

cases.push({ name: 'Gatewayのみ確認・最終Provider不明／最終Providerの契約条件unknownはdeny', run: async () => {
  const b = structuredClone(rev1.row.body)
  const row = { ...rev1.row, body: b, content_sha256: (await import('../src/canon.mjs')).canonicalDigest(b) }
  b.finalProvider.verified = false
  const r1 = evaluateProviderProfile({ ...row, content_sha256: (await import('../src/canon.mjs')).canonicalDigest(b) }, reqFor(), nowMs)
  assert.equal(r1.allowed, false)
  assert.ok(r1.reasons.includes('FINAL_PROVIDER_NOT_VERIFIED'))

  const b2 = structuredClone(rev1.row.body)
  b2.finalProvider.retention.inference = 'unknown'
  const r2 = evaluateProviderProfile({ ...row, body: b2, content_sha256: (await import('../src/canon.mjs')).canonicalDigest(b2) }, reqFor(), nowMs)
  assert.equal(r2.allowed, false)
  assert.ok(r2.reasons.includes('FINAL_PROVIDER_RETENTION_UNKNOWN'))

  // 名称に既知Provider名が入っていても条件unknownなら許可しない（名前推測禁止）
  const b3 = structuredClone(rev1.row.body)
  b3.finalProvider.id = 'openai-known-name'
  b3.finalProvider.modelHint = 'gpt-4o'
  b3.finalProvider.trainingPolicy = 'unknown'
  const r3 = evaluateProviderProfile({ ...row, body: b3, content_sha256: (await import('../src/canon.mjs')).canonicalDigest(b3) }, reqFor(), nowMs)
  assert.equal(r3.allowed, false)
  return { gatewayOnlyAllowed: r1.allowed, unknownRetentionAllowed: r2.allowed, knownNameWithUnknownTermsAllowed: r3.allowed }
} })

cases.push({ name: 'endpoint/model/region不一致、retention/training/ZDR unknown・未対応・未enabledはdeny', run: async () => {
  const casesList = [
    ['endpoint origin不一致', null, reqFor({ endpointOrigin: 'https://api.moonshot.ai' })],
    ['model不一致', null, reqFor({ modelId: 'c2-model-b' })],
    ['region不一致', (b) => { b.finalProvider.processingRegions = ['us-only'] }, reqFor()],
    ['retention unknown', (b) => { b.gateway.retention.monitoring = 'unknown' }, reqFor()],
    ['training may-be-used', (b) => { b.finalProvider.trainingPolicy = 'may-be-used' }, reqFor()],
    ['ZDR対応だが未有効化', (b) => { b.finalProvider.zdrSupported = true; b.finalProvider.zdrEnabled = false }, reqFor()],
    ['ZDR条件unknown（zdrEnabled欠損）', (b) => { delete b.gateway.zdrEnabled; b.gateway.retention.inference = 'zero' }, reqFor()],
    ['unverifiedFields残存', (b) => { b.unverifiedFields = ['gateway.retention.cacheFiles'] }, reqFor()],
    ['確認根拠URI欠損', (b) => { b.finalProvider.evidenceUrls = [] }, reqFor()],
    ['reviewDueAt超過（Gateway側）', (b) => { b.gateway.reviewDueAtMs = nowMs - 1 }, reqFor()],
  ]
  const results = []
  for (const [name, mut, req] of casesList) {
    const b = structuredClone(rev1.row.body)
    if (mut) mut(b)
    const row = { ...rev1.row, body: b, content_sha256: (await import('../src/canon.mjs')).canonicalDigest(b) }
    const d = evaluateProviderProfile(row, req, nowMs)
    assert.equal(d.allowed, false, `${name} が許可された`)
    results.push({ name, outcomeKind: d.outcomeKind, reasons: d.reasons })
  }
  return { rejectedCount: results.length, results }
} })

cases.push({ name: 'Profile Rev.1とRev.2：旧RunはRev.1・新RunはRev.2を参照し、不変版の内容hashも安定', run: async () => {
  const b2 = { ...structuredClone(rev1.row.body), modelId: 'c2-model-a', note: 'rev2-updated-contract-check', reviewDueAtMs: 9_500_000 }
  b2.finalProvider.evidenceUrls = ['https://platform.example.invalid/terms', 'https://platform.example.invalid/updates/2']
  const rev2 = await insertProfileRevision(ownerActor, admin, b2)
  assert.equal(rev2.ok, true)
  assert.equal(rev2.row.revision_no, 2)
  assert.equal(rev2.digestStableAcrossJsonb, true)

  // 過去Run＋Attempt（非公開メタデータにRev.1 ID固定）
  const pastRun = (await admin.query(`insert into siso.runs (kind, source_id, input_version, original_file_id, created_by, status) values ('ocr_evaluate',$1,1,$2,$3,'succeeded') returning id`, [base.sourceId, base.original.id, base.actorId])).rows[0]
  const pastAtt = (await admin.query(`insert into siso.attempts (run_id, seq, provider, outcome, result) values ($1,1,'local-stub','settled',$2) returning id`, [pastRun.id, JSON.stringify({ providerProfileRevisionId: rev1.row.id, providerProfileContentSha256: rev1.row.content_sha256 })])).rows[0]
  void pastAtt
  const newRun = (await admin.query(`insert into siso.runs (kind, source_id, input_version, original_file_id, created_by, status) values ('ocr_evaluate',$1,1,$2,$3,'succeeded') returning id`, [base.sourceId, base.original.id, base.actorId])).rows[0]
  await admin.query(`insert into siso.attempts (run_id, seq, provider, outcome, result) values ($1,1,'local-stub','settled',$2)`, [newRun.id, JSON.stringify({ providerProfileRevisionId: rev2.row.id })])

  const oldRef = (await admin.query(`select result from siso.attempts where run_id=$1`, [pastRun.id])).rows[0].result
  const oldProfileId = JSON.parse(oldRef).providerProfileRevisionId
  const loadedOld = (await admin.query(`select * from c2_poc.provider_profiles where id=$1`, [oldProfileId])).rows[0]
  assert.equal(loadedOld.revision_no, 1)
  assert.equal(loadedOld.content_sha256, rev1.row.content_sha256)
  const newProfile = (await admin.query(`select * from c2_poc.provider_profiles where profile_key=$1 order by revision_no desc limit 1`, [PROFILE_KEY])).rows[0]
  assert.equal(newProfile.revision_no, 2)
  return { pastRunRevisionNo: loadedOld.revision_no, newRunResolvedRevisionNo: newProfile.revision_no, oldContentUnchanged: loadedOld.content_sha256 === rev1.row.content_sha256 }
} })

cases.push({ name: '実Adapter経由のmodel mismatch：Adapterは要求modelを返すため応答json.model照合が必要。実費は記録・成果は確定せず自動切替0', run: async () => {
  const providerSettings = {
    kind: 'moonshot',
    apiKey: DUMMY_SECRET,
    modelId: 'c2-model-a',
    // 既存validateBaseUrlはHTTPをリテラルloopbackのみ許可するため、論理baseUrlは127.0.0.1とし、実接続は注入fetchImplでinternal network内stubへ送る
    baseUrl: 'http://127.0.0.1:8080/v1',
    timeoutMs: 10_000,
    maxOutputTokens: 512,
    useOpenCode: true,
    useOpenCodeTokenHelper: false,
    openCodeHelperPath: '',
    price: { version: 'price-v1', inputUsdPerMillion: 2, outputUsdPerMillion: 8 },
  }
  let capturedResponseJson = null
  const captureFetch = async (url, init) => {
    const u = new URL(String(url))
    assert.equal(u.hostname, '127.0.0.1')
    const res = await fetch(`${process.env.C2_STUB_ORIGIN}${u.pathname}`, init)
    capturedResponseJson = JSON.parse(await res.clone().text())
    return res
  }
  const adapter = createOpenAICompatibleAdapter('moonshot', providerSettings, { fetchImpl: captureFetch })

  // 1) 不一致モデルをstubから返させる
  await stubControl('/__control/behavior', 'POST', { mode: 'normal', responseModel: 'c2-model-OTHER-UPSTREAM' })
  const stubBefore = (await stubControl('/__control/stats')).total
  const res = await adapter.invoke({ images: [{ base64: TINY_PNG_BASE64, mimeType: 'image/png' }], ocrText: '合成OCR', prompt: '合成プロンプト', timeoutMs: 10_000 })
  assert.equal(res.ok, true)
  assert.equal(res.modelId, 'c2-model-a', '既存Adapterの戻り値modelIdは要求modelをそのまま返す（応答model未反映）')
  assert.equal(capturedResponseJson.model, 'c2-model-OTHER-UPSTREAM', '実レスポンス内のmodelは別モデル')

  const modelCheck = checkReportedModel(rev1.row.body, capturedResponseJson.model)
  assert.equal(modelCheck.ok, false)
  assert.equal(modelCheck.code, 'RESPONSE_MODEL_MISMATCH')

  // 費用は発生したため記録し、成果Artifactは確定せずRunを失敗終端にする（自動Provider切替は行わない）
  const chargedCents = usdToReservedCents(res.costUsd)
  const runMm = (await admin.query(`insert into siso.runs (kind, source_id, input_version, original_file_id, created_by, status) values ('ocr_evaluate',$1,1,$2,$3,'running') returning id`, [base.sourceId, base.original.id, base.actorId])).rows[0]
  const attMm = (await admin.query(`insert into siso.attempts (run_id, seq, provider, outcome, usage_units, cost_cents, result) values ($1,1,'local-stub-oc','response_received',$2,$3,$4) returning id`, [runMm.id, res.usage.totalTokens, chargedCents, JSON.stringify({ policyRejection: modelCheck.code, expectedModel: modelCheck.expectedModel, reportedModel: modelCheck.reportedModel, requestId: res.requestId, requestBodySha256: res.requestBodySha256 })])).rows[0]
  await admin.query(`update siso.runs set status='failed', finalized_at=now(), result=$2 where id=$1`, [runMm.id, JSON.stringify({ failureCode: 'response_model_mismatch', attemptId: attMm.id })])

  const artifactsForRun = (await admin.query(`select count(*)::int as c from siso.artifacts where run_id=$1`, [runMm.id])).rows[0].c
  assert.equal(artifactsForRun, 0)
  assert.equal((await stubControl('/__control/stats')).total - stubBefore, 1, '自動リトライ・別Provider切替の追加送信がないこと')

  // 2) 一致モデルではmodelCheckが通ること
  await stubControl('/__control/behavior', 'POST', { mode: 'normal' })
  assert.equal(checkReportedModel(rev1.row.body, 'c2-model-a').ok, true)
  await stubControl('/__control/behavior', 'POST', { mode: 'normal' })

  return { adapterReturnedModel: res.modelId, wireResponseModel: capturedResponseJson.model, modelMismatchDetectedByProfileCheck: modelCheck.code, chargedCentsRecorded: chargedCents, costUsd: res.costUsd, artifactsConfirmed: artifactsForRun, stubCallsForAttempt: 1 }
} })

cases.push({ name: 'Secret scan：Profile・公開DTO・DB保存行・stub永続ログにAPIキー/Bearer値が0件', run: async () => {
  const dbBodies = (await admin.query(`select body::text as t from c2_poc.provider_profiles`)).rows.map((r) => r.t).join('\n')
  const dtoStr = JSON.stringify(publicProfileDto(rev1.row))
  const ledgerText = fs.readFileSync('/evidence/stub-receiver-ledger.ndjson', 'utf8')
  for (const corpus of [JSON.stringify(rev1.row.body), dbBodies, dtoStr, ledgerText]) {
    assert.ok(!corpus.includes(DUMMY_SECRET), 'ダミーAPIキーの値が漏れている')
    assert.ok(!/Bearer\s+[A-Za-z0-9._-]{12,}/.test(corpus), 'Bearer値形式の文字列が含まれている')
  }
  return { scannedTargets: ['profile_body', 'db_rows_jsonb', 'public_dto', 'stub_persistent_ledger'], secretValueMatches: 0 }
} })

const suite = await runNamedTests('S3', cases)
const pass = suite.status === 'pass'
await pools.admin.end()
await pools.app.end()

await saveEvidence('S3', {
  gitHead: s2.gitHead,
  stagePoC: 'PoC-B',
  fixtureIds: [`synthetic:profile-rev1-id:${rev1.row.id}`, `synthetic:source:${base.sourceId}`],
  commands: ['docker compose exec -T worker node --experimental-strip-types .../stages/s3.mjs'],
  suite,
  keyFindings: [
    '既存createOpenAICompatibleAdapterの戻り値modelIdは要求値(settings.modelId)であり、応答JSONのmodelは見ていないことを実通信 stub で実証した。C2ではSDK/HTTP応答のmodelとProfile期待modelの照合を追加する必要がある',
    'ProfileのJSONBをPostgreSQLへ保存・読戻ししても canonicalDigest が一致することを確認（jsonb::textをhash対象にしない方針と整合）',
    'secretRefは環境変数名の文字列のみを保持し、Profile/DTO/DB/stub永続ログへ秘密値が出ないことをスキャンした',
  ],
  verdict: pass ? 'pass' : 'fail',
  proceedToNextStage: pass,
})
console.log(JSON.stringify({ stage: 'S3', status: pass ? 'pass' : 'fail', passed: suite.passed, failed: suite.failed, failures: suite.results.filter((r) => r.status === 'fail') }, null, 2))
process.exit(pass ? 0 : 1)
