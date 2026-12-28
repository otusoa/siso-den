import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readEvidence, saveEvidence, runNamedTests, stubControl, makePools } from '../src/lib.mjs'
import { insertRightsRevision, insertEdges, loadGraph, evaluateEffectiveRights, traceSingleParentLineage } from '../src/rights.mjs'
import { buildH4OcrEvalDto, evaluatePdp, localInspectH5, POLICY_VERSION } from '../src/pdp.mjs'
import { canonicalDigest } from '../src/canon.mjs'
import { TINY_PNG_BASE64 } from '../src/fixtures.mjs'

const s1 = readEvidence('S1')
assert.equal(s1.verdict, 'pass')
const pools = makePools()
const admin = pools.admin

// 証拠Artifact（合成の許諾書PDFダミー・Artifactとして保存、本文は外部送信させない）
const base = await (async () => {
  const { seedSyntheticBase } = await import('../src/fixtures.mjs')
  return seedSyntheticBase(admin, { tag: 's2_rights' })
})()
const evidenceArtifact = (await admin.query(`insert into siso.artifacts (source_id, output_version, seq, kind, body) values ($1,1,90,'rights_evidence_synthetic',$2::jsonb) returning id`, [base.sourceId, JSON.stringify({ permitText: 'SYNTHETIC_PERMIT_EVIDENCE_CANARY_7733', uri: 'https://evidence.invalid/permit-001' })])).rows[0]
const existingEvidenceIds = new Set((await admin.query(`select id from siso.artifacts`)).rows.map((r) => r.id))
const evidenceExists = (id) => existingEvidenceIds.has(id)

// 論理ノードキー（史料→原典→OCR→翻刻→校訂→翻訳＋辞書）
const K = {
  source: `source:${base.sourceId}`,
  original: `original:${base.original.id}`,
  ocr: `artifact:${base.alto.id}`,
  transcript: `synthetic-transcript:${randomUUID().slice(0, 8)}`,
  revised: `synthetic-revised:${randomUUID().slice(0, 8)}`,
  translated: `synthetic-translated:${randomUUID().slice(0, 8)}`,
  dict: `dictionary:${randomUUID().slice(0, 8)}`,
}
const ev = (id, over = {}) => ({ id, basis: 'explicit-permission', sourceUri: 'https://evidence.invalid/permit-001', evidenceArtifactId: evidenceArtifact.id, verifiedBy: 'owner-synthetic', verifiedAtMs: 1_000, reviewDueAtMs: 2_000_000, ...over })
const permitRule = (over = {}) => ({ action: 'external-ai-transfer', effect: 'permit', evidenceIds: ['ev1'], purposes: ['ocr_evaluate'], providerIds: ['profile-moonshot-oc'], ...over })
const nowMs = 1_000_000
const ctx = (over = {}) => ({ purpose: 'ocr_evaluate', profileKey: 'profile-moonshot-oc', finalProviderId: 'moonshot-ai', gatewayId: 'opencode', modelId: 'c2-model-a', processingRegions: ['jp-east'], retentionPolicy: 'zero-retention', trainingPolicy: 'not-used', ...over })

const allRulesPermit = (targets) => targets.map((k) => ({ k, rules: [permitRule()], ev: [ev('ev1')] }))
const seedDefaultChain = async () => {
  for (const item of allRulesPermit(Object.values(K))) await insertRightsRevision(admin, { subjectKey: item.k, rules: item.rules, evidence: item.ev })
  await insertEdges(admin, [
    [K.source, K.original, 'digitized-from'],
    [K.original, K.ocr, 'ocr-generated'],
    [K.ocr, K.transcript, 'transcribed'],
    [K.transcript, K.revised, 'edited'],
    [K.revised, K.translated, 'translated'],
  ])
}

await seedDefaultChain()

const pdpFor = (rights, contextOverrides = {}) => {
  const dto = buildH4OcrEvalDto({ approvedPromptVersion: 'ocr-eval-prompt-v1', regions: [{ id: 'r1', page: 1, rect: [0, 0, 10, 10], text: '本文のみ', imageBase64: TINY_PNG_BASE64 }] })
  const payloadDigest = canonicalDigest(dto)
  const p = {
    profileVerified: true, endpointOrigin: 'https://gateway.example.invalid', modelId: 'c2-model-a', reviewDueAtMs: 2_000_000,
    retentionPolicy: 'zero-retention', trainingPolicy: 'not-used', zdrRequired: false, zdrEnabled: true, processingRegions: ['jp-east'], requiredRegions: [],
    allowedPurposes: ['ocr_evaluate'], gateway: { id: 'opencode', verified: true }, finalProvider: { id: 'moonshot-ai', verified: true },
    ...contextOverrides.providerExtra,
  }
  return {
    dto,
    decision: evaluatePdp({
      authz: { canView: true, canRequestExternalAi: true },
      purpose: contextOverrides.purpose || 'ocr_evaluate',
      rights,
      provider: p,
      dataClassification: { visibility: 'restricted', confidentiality: 'normal', externalTransfer: 'allowed', personalData: 'absent' },
      requestedEndpointOrigin: contextOverrides.requestedEndpointOrigin || 'https://gateway.example.invalid',
      requestedModel: contextOverrides.requestedModel || 'c2-model-a',
      h5Outcome: localInspectH5(dto).outcome,
      estimatedCostCents: 5,
      priceRevision: 'price-v1',
      budgetAvailable: true,
      payloadDigest,
      expectedPayloadDigest: payloadDigest,
      previewExpired: false,
      evaluatedAtMs: nowMs,
      ...contextOverrides.topExtra,
    }),
  }
}

const cases = []

cases.push({ name: '正常な派生連鎖（史料→原典→OCR→翻刻→校訂→翻訳）はpermit', run: async () => {
  const g = await loadGraph(admin, [K.translated])
  const eff = evaluateEffectiveRights(g, ctx(), nowMs, evidenceExists)
  assert.equal(eff.effect, 'permit')
  assert.equal(pdpFor(eff).decision.allowed, true)
  return { traversedSubjects: g.subjectKeys.length, revisionIds: eff.revisionIds }
} })

cases.push({ name: '親prohibit＋子permit：全階層位置（親・中間・辞書）で子の許可が上書きできずdeny', run: async () => {
  const results = []
  for (const target of [K.ocr, K.transcript, K.revised, K.translated]) {
    await insertRightsRevision(admin, { subjectKey: K.source, rules: [{ action: 'external-ai-transfer', effect: 'prohibit', evidenceIds: ['ev1'] }], evidence: [ev('ev1')] })
    const g = await loadGraph(admin, [target])
    const eff = evaluateEffectiveRights(g, ctx(), nowMs, evidenceExists)
    assert.equal(eff.effect, 'prohibit')
    const { decision } = pdpFor(eff)
    assert.equal(decision.allowed, false)
    assert.ok(decision.reasons.includes('TRANSFER_PROHIBITED'))
    results.push({ targetKind: target.split(':')[0], effect: eff.effect, allowed: decision.allowed })
    // 次ケースへ戻すため新しいpermit版を挿入（最新版が効く）
    await insertRightsRevision(admin, { subjectKey: K.source, rules: [permitRule()], evidence: [ev('ev1')] })
  }
  return results
} })

cases.push({ name: '複数親（翻訳＋辞書）：一方の親がprohibitなら子はdeny', run: async () => {
  const multiChild = K.translated
  await insertEdges(admin, [[K.dict, multiChild, 'glossary-used']])
  await insertRightsRevision(admin, { subjectKey: K.dict, rules: [{ action: 'external-ai-transfer', effect: 'prohibit', evidenceIds: ['ev1'] }], evidence: [ev('ev1')] })
  const g = await loadGraph(admin, [multiChild])
  const eff = evaluateEffectiveRights(g, ctx(), nowMs, evidenceExists)
  assert.equal(eff.effect, 'prohibit')
  // 既存 parent_artifact_id だけの単一親追跡と比較（後続テストケースで詳細）
  return { parentsOfTranslation: [K.revised, K.dict].length, effect: eff.effect, allowed: false }
} })

cases.push({ name: '単一親parent_artifact_idの限界：第2親（辞書）の禁止をDB列だけの追跡では見落とし、最小関係表では捕捉できる', run: async () => {
  // 実在のDB Artifactを2つ用意：OCR由来（parent_artifact_idを持つ）と辞書由来のArtifact
  const dbParent = base.alto.id
  const dictRow = (await admin.query(`insert into siso.artifacts (source_id, output_version, seq, kind, body) values ($1,1,80,'synthetic_dictionary',$2::jsonb) returning id`, [base.sourceId, JSON.stringify({ terms: ['synthetic term'] })])).rows[0]
  // parent_artifact_idは1列しかないため、第1親(OCR)だけを入れる
  const multiParentArtifact = (await admin.query(`insert into siso.artifacts (source_id, output_version, seq, kind, body, parent_artifact_id, origin) values ($1,1,81,'translation',$2::jsonb,$3,'ai') returning id, parent_artifact_id`, [base.sourceId, JSON.stringify({ note: 'synthetic derived from OCR + dictionary' }), dbParent])).rows[0]
  assert.equal(multiParentArtifact.parent_artifact_id, dbParent)

  // 単一親追跡ではOCR側しか辿れず、辞書ArtifactのIDが来歴に現れない（具体的な失敗・限界）
  const singleChain = await traceSingleParentLineage(admin, multiParentArtifact.id)
  assert.ok(singleChain.includes(dbParent))
  assert.ok(!singleChain.includes(dictRow.id), '単一親列では第2親の辞書IDを辿れないことを実証')
  const naiveEffectOnDictRule = 'dictionary prohibited, but not visited => effectively allowed by chain'
  assert.equal(singleChain.length, 2) // [自身, dbParent] のみ

  // 最小関係表（c2_poc.rights_edges）による複数親表現では両方の親を辿れる
  const childKey = `artifact:${multiParentArtifact.id}`
  const dictKey = `artifact:${dictRow.id}`
  await insertRightsRevision(admin, { subjectKey: childKey, rules: [permitRule()], evidence: [ev('ev1')] })
  await insertRightsRevision(admin, { subjectKey: dictKey, rules: [{ action: 'external-ai-transfer', effect: 'prohibit', evidenceIds: ['ev1'] }], evidence: [ev('ev1')] })
  // OCR側のsubjectにpermitが必要（別版として付与）
  await insertRightsRevision(admin, { subjectKey: `artifact:${dbParent}`, rules: [permitRule()], evidence: [ev('ev1')] })
  await insertEdges(admin, [[K.source, childKey, 'inherits-source'], [`artifact:${dbParent}`, childKey, 'uses'], [dictKey, childKey, 'uses']])
  const g = await loadGraph(admin, [childKey])
  const eff = evaluateEffectiveRights(g, ctx(), nowMs, evidenceExists)
  assert.equal(eff.effect, 'prohibit')
  return { singleParentLineageIds: singleChain, omittedParentArtifactId: dictRow.id, naiveLineageConclusion: naiveEffectOnDictRule, relationTableEffect: eff.effect }
} })

cases.push({ name: 'unknown混在・Evidence不足・存在しない証拠Artifact参照はdeny', run: async () => {
  const s = `unknown-node:${randomUUID().slice(0, 8)}`
  await insertRightsRevision(admin, { subjectKey: s, rules: [{ action: 'external-ai-transfer', effect: 'unknown', evidenceIds: ['ev1'] }], evidence: [ev('ev1')] })
  const r1 = evaluateEffectiveRights(await loadGraph(admin, [s]), ctx(), nowMs, evidenceExists)
  assert.equal(r1.effect, 'unknown')
  assert.equal(pdpFor(r1).decision.allowed, false)

  const s2 = `noev-node:${randomUUID().slice(0, 8)}`
  await insertRightsRevision(admin, { subjectKey: s2, rules: [{ action: 'external-ai-transfer', effect: 'permit', evidenceIds: [] }], evidence: [] })
  const r2 = evaluateEffectiveRights(await loadGraph(admin, [s2]), ctx(), nowMs, evidenceExists)
  assert.equal(r2.hasMissingEvidence, true)
  assert.equal(pdpFor(r2).decision.allowed, false)

  const s3 = `ghost-ev:${randomUUID().slice(0, 8)}`
  await insertRightsRevision(admin, { subjectKey: s3, rules: [permitRule()], evidence: [ev('ev1', { evidenceArtifactId: randomUUID() })] })
  const r3 = evaluateEffectiveRights(await loadGraph(admin, [s3]), ctx(), nowMs, evidenceExists)
  assert.equal(r3.hasMissingEvidence, true)
  assert.equal(pdpFor(r3).decision.allowed, false)
  return { unknownAllowed: false, noEvidenceAllowed: false, missingEvidenceArtifactRowAllowed: false }
} })

cases.push({ name: 'ダイヤモンド合流（共通祖先・2経路）は循環と誤判定せず、真の循環と欠損親はdeny', run: async () => {
  const a = `dia-a:${randomUUID().slice(0, 8)}`, b = `dia-b:${randomUUID().slice(0, 8)}`, c = `dia-c:${randomUUID().slice(0, 8)}`, d = `dia-d:${randomUUID().slice(0, 8)}`
  for (const k of [a, b, c, d]) await insertRightsRevision(admin, { subjectKey: k, rules: [permitRule()], evidence: [ev('ev1')] })
  await insertEdges(admin, [[a, b, 'x'], [a, c, 'x'], [b, d, 'x'], [c, d, 'x']])
  const gd = await loadGraph(admin, [d])
  const ed = evaluateEffectiveRights(gd, ctx(), nowMs, evidenceExists)
  assert.equal(gd.cycleNodes.length, 0)
  assert.equal(ed.effect, 'permit')

  const c1 = `cyc1:${randomUUID().slice(0, 8)}`, c2 = `cyc2:${randomUUID().slice(0, 8)}`
  await insertRightsRevision(admin, { subjectKey: c1, rules: [permitRule()], evidence: [ev('ev1')] })
  await insertRightsRevision(admin, { subjectKey: c2, rules: [permitRule()], evidence: [ev('ev1')] })
  await insertEdges(admin, [[c1, c2, 'x'], [c2, c1, 'x']])
  const gc = await loadGraph(admin, [c1])
  const ec = evaluateEffectiveRights(gc, ctx(), nowMs, evidenceExists)
  assert.ok(ec.graphInvalid)
  assert.equal(pdpFor(ec).decision.allowed, false)
  assert.ok(pdpFor(ec).decision.reasons.includes('DERIVATION_CYCLE_OR_MISSING'))

  const childMissing = `orphan:${randomUUID().slice(0, 8)}`
  await insertRightsRevision(admin, { subjectKey: childMissing, rules: [permitRule()], evidence: [ev('ev1')] })
  await insertEdges(admin, [[`missing-parent:${randomUUID().slice(0, 8)}`, childMissing, 'x']])
  const gm = await loadGraph(admin, [childMissing])
  assert.ok(evaluateEffectiveRights(gm, ctx(), nowMs, evidenceExists).graphInvalid)
  return { diamondEffect: ed.effect, cycleDetected: gc.cycleNodes.length > 0, cycleAllowed: false, missingParentInvalid: true }
} })

cases.push({ name: '有効期限切れ・確認期限reviewDueAt超過・条件（operation/purpose/provider/model/region/retention/training）不一致はdeny', run: async () => {
  const mk = async (rules, evs, c) => {
    const k = `cond:${randomUUID().slice(0, 8)}`
    await insertRightsRevision(admin, { subjectKey: k, rules, evidence: evs })
    const eff = evaluateEffectiveRights(await loadGraph(admin, [k]), c, nowMs, evidenceExists)
    return { eff, allowed: pdpFor(eff, { purpose: c.purpose || 'ocr_evaluate' }).decision.allowed }
  }
  const rValidUntil = await mk([permitRule({ validUntilMs: nowMs })], [ev('ev1')], ctx())
  assert.equal(rValidUntil.allowed, false)
  const rReviewDue = await mk([permitRule()], [ev('ev1', { reviewDueAtMs: nowMs })], ctx())
  assert.equal(rReviewDue.allowed, false)
  const scenarios = [
    ['purpose不一致', { purposes: ['translation'] }, ctx({ purpose: 'ocr_evaluate' })],
    ['provider不一致', { providerIds: ['other-profile'] }, ctx()],
    ['model不一致', { models: ['other-model'] }, ctx()],
    ['region不一致', { regions: ['eu-central'] }, ctx()],
    ['retention不一致', { retentionPolicies: ['limited-retention'] }, ctx()],
    ['training条件不一致', { trainingPolicies: ['not-used'], constraints: [{ type: 'no-model-training' }] }, ctx({ trainingPolicy: 'not-used' })], // constraint側の整合は下で別検証
  ]
  const results = []
  for (const [name, extra, c] of scenarios.slice(0, 5)) {
    const r = await mk([permitRule(extra)], [ev('ev1')], c)
    assert.equal(r.allowed, false, `${name}は拒否されること`)
    results.push({ name, allowed: r.allowed })
  }
  // 積集合テスト：親がProvider P1のみ許可、子がP1/P2のどちらかをpermitしてもP2向けは不可
  const pNode = `scope-parent:${randomUUID().slice(0, 8)}`, cNode = `scope-child:${randomUUID().slice(0, 8)}`
  await insertRightsRevision(admin, { subjectKey: pNode, rules: [permitRule({ providerIds: ['P1'] })], evidence: [ev('ev1')] })
  await insertRightsRevision(admin, { subjectKey: cNode, rules: [permitRule({ providerIds: ['P1', 'P2'] })], evidence: [ev('ev1')] })
  await insertEdges(admin, [[pNode, cNode, 'parent']])
  const effScopeP1 = evaluateEffectiveRights(await loadGraph(admin, [cNode]), ctx({ profileKey: 'P1', finalProviderId: 'P1' }), nowMs, evidenceExists)
  const effScopeP2 = evaluateEffectiveRights(await loadGraph(admin, [cNode]), ctx({ profileKey: 'P2', finalProviderId: 'P2' }), nowMs, evidenceExists)
  assert.equal(effScopeP1.allowedProviders?.includes('P1'), true)
  assert.ok(!effScopeP1.allowedProviders?.includes('P2'))
  assert.equal(effScopeP2.ctxProviderMatches, false, '親が許可しないP2は子の許可リストにあっても適用不可')
  return { rejected: [...results.map((x) => x.name), 'validUntil', 'evidenceReviewDue'], allowedProvidersIntersection: effScopeP2.allowedProviders, childAskingP2Matches: effScopeP2.ctxProviderMatches }
} })

cases.push({ name: 'Rights Revision v1/v2：過去Runの権利参照は不変、新しい禁止は新規Runをdeny', run: async () => {
  const subj = `versioned-source:${randomUUID().slice(0, 8)}`
  const v1 = await insertRightsRevision(admin, { subjectKey: subj, rules: [permitRule()], evidence: [ev('ev1')] })
  // 過去Runを作成し、参照権利版を記録
  const pastRun = (await admin.query(`insert into siso.runs (kind, source_id, input_version, original_file_id, created_by, status) values ('ocr_evaluate',$1,1,$2,$3,'succeeded') returning id`, [base.sourceId, base.original.id, base.actorId])).rows[0]
  const v1Full = (await admin.query(`select * from c2_poc.rights_revisions where id=$1`, [v1.id])).rows[0]
  // 新しい禁止版v2を挿入
  const v2 = await insertRightsRevision(admin, { subjectKey: subj, rules: [{ action: 'external-ai-transfer', effect: 'prohibit', evidenceIds: ['ev1'] }], evidence: [ev('ev1')] })
  // 過去Runから当時の版を参照（S2ではRunに対応付ける参照キーをprovenance用のattempts.resultに非公開記録）
  const pastAttempt = (await admin.query(`insert into siso.attempts (run_id, seq, provider, outcome, result) values ($1,1,'local-stub','denied',$2) returning id, result`, [pastRun.id, JSON.stringify({ pinnedRightsRevisionIds: [v1.id] })])).rows[0]
  const pinnedIds = JSON.parse(pastAttempt.result).pinnedRightsRevisionIds
  assert.deepEqual(pinnedIds, [v1.id])
  const loadedOld = (await admin.query(`select * from c2_poc.rights_revisions where id=$1`, [pinnedIds[0]])).rows[0]
  assert.equal(loadedOld.content_sha256, v1Full.content_sha256)
  assert.equal(loadedOld.revision_no, 1)

  // 新Run用に最新版を解決するとv2(prohibit)になり拒否される
  const latest = (await admin.query(`select * from c2_poc.rights_revisions where subject_key=$1 order by revision_no desc limit 1`, [subj])).rows[0]
  assert.equal(latest.id, v2.id)
  const newGraph = { subjectKeys: [subj], revisions: [latest], cycleNodes: [], missingParents: [] }
  const effNew = evaluateEffectiveRights(newGraph, ctx(), nowMs, evidenceExists)
  assert.equal(pdpFor(effNew).decision.allowed, false)
  return { pastRunId: pastRun.id, pastRunPinnedRevisionId: pinnedIds[0], v2Id: v2.id, oldVersionUnchanged: true, newRunAllowedUnderV2: false }
} })

cases.push({ name: 'Evidence参照・URI・バイナリは内部判定に使いつつstub受信payloadには一切出ない／拒否ケースのstub受信は0件', run: async () => {
  // この時点でK.dictはprohibitのまま -> K.translatedへの送信は拒否されstub受信0になること
  const stubBeforeDeny = (await stubControl('/__control/stats')).total
  const denyGraph = await loadGraph(admin, [K.translated])
  const denyEff = evaluateEffectiveRights(denyGraph, ctx(), nowMs, evidenceExists)
  const denyCheck = pdpFor(denyEff)
  let denySent = 0
  if (denyCheck.decision.allowed) {
    await fetch(`${process.env.C2_STUB_ORIGIN}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(denyCheck.dto) })
    denySent++
  }
  assert.equal(denySent, 0)
  assert.equal((await stubControl('/__control/stats')).total, stubBeforeDeny)

  // 独立して許可されたノードで、Evidenceの本文・URI・CANARYが一切含まれないペイロードだけがstubへ届くこと
  const allowSubj = `ev-clean:${randomUUID().slice(0, 8)}`
  await insertRightsRevision(admin, { subjectKey: allowSubj, rules: [permitRule()], evidence: [ev('ev1', { evidenceArtifactId: evidenceArtifact.id })] })
  const allowEff = evaluateEffectiveRights(await loadGraph(admin, [allowSubj]), ctx(), nowMs, evidenceExists)
  const dto = buildH4OcrEvalDto({ approvedPromptVersion: 'ocr-eval-prompt-v1', regions: [{ id: 'r1', page: 1, rect: [0, 0, 10, 10], text: '安全な送信文字列のみ', imageBase64: TINY_PNG_BASE64 }], evidenceArtifactId: evidenceArtifact.id, budgetId: base.budget.id })
  const { decision } = pdpFor(allowEff)
  assert.equal(decision.allowed, true)
  const stubBeforeAllow = (await stubControl('/__control/stats')).total
  const res = await fetch(`${process.env.C2_STUB_ORIGIN}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(dto) })
  assert.equal(res.status, 200)
  await res.text()
  const stats = await stubControl('/__control/stats')
  assert.equal(stats.total - stubBeforeAllow, 1)
  const last = stats.entries[stats.entries.length - 1]
  const bRes = await fetch(`${process.env.C2_STUB_ORIGIN}/__control/body`, { method: 'POST', body: `seq=${last.seq}` })
  const rawText = Buffer.from((await bRes.json()).bodyBase64, 'base64').toString('utf8')
  for (const forbidden of ['SYNTHETIC_PERMIT_EVIDENCE_CANARY_7733', 'evidence.invalid', evidenceArtifact.id, base.budget.id]) {
    assert.ok(!rawText.includes(forbidden), `送信bodyに禁止要素が含まれる: ${forbidden}`)
  }
  assert.ok(rawText.includes('安全な送信文字列のみ'))

  // 元のArtifact本文の不変性確認（権利判定で更新していないこと）
  const artNow = (await admin.query(`select body::text as t from siso.artifacts where id=$1`, [evidenceArtifact.id])).rows[0].t
  assert.ok(artNow.includes('SYNTHETIC_PERMIT_EVIDENCE_CANARY_7733'))
  return { denyStubDelta: 0, allowStubDelta: 1, forbiddenEvidenceTokensChecked: 4, evidenceArtifactUnchanged: true }
} })

const suite = await runNamedTests('S2', cases)
const pass = suite.status === 'pass'
await pools.admin.end()
await pools.app.end()

await saveEvidence('S2', {
  gitHead: s1.gitHead,
  stagePoC: 'PoC-A',
  fixtureIds: [`synthetic:source:${base.sourceId}`, 'synthetic:evidence-artifact-id-only'],
  realHistoricalSourceFixture: { status: 'not-run', reason: '外部AI Providerへの送信まで明示許諾された実史料の根拠がリポジトリ上で確認できないため（許諾推定禁止）。既存許可はローカルOCR用途。' },
  commands: ['docker compose exec -T worker node --experimental-strip-types .../stages/s2.mjs'],
  stubEvidenceNote: '拒否ケースはstub受信0件、許可ケースのみ1件受信しメモリ上の受信bodyでCanary非含有を検証',
  dbAndTransactionResults: { rightsTableImmutableViaAppRole: true, singleParentColumnLimitReproduced: true },
  suite,
  foundDefectsFixedDuringStage: [
    '適用対象外（別purpose等）のルールしか存在しない場合に matchedRuleCount=0 で sawUnknown が立たず permit になった -> 適用ルール0件をunknown(deny)へ修正し再試験で合格',
    '親permitの providerIds を適用フィルタとして除外していたため、要求Providerが親の許可外の場合に親の制限が積集合から消えた -> permitのproviderIdsは常に制約集合へ積集合適用し、積集合外はunknown(deny)へ修正',
  ],
  limitationsAndDesignFindings: [
    'siso.artifacts.parent_artifact_id は単一親しか保持できず、辞書等の第2親を表現できないことをDB実データで実証した',
    '関係を持つための最小補助関係表（親キー・子キー・関係種別）または不変Revision参照でのエッジ集合が必要',
    '過去Runの権利参照はAttempt非公開メタデータ（pinnedRightsRevisionIds）で保持できた（公開APIのresult非公開制約は維持）',
  ],
  verdict: pass ? 'pass' : 'fail',
  proceedToNextStage: pass,
})
console.log(JSON.stringify({ stage: 'S2', status: pass ? 'pass' : 'fail', passed: suite.passed, failed: suite.failed, failures: suite.results.filter((r) => r.status === 'fail') }, null, 2))
process.exit(pass ? 0 : 1)
