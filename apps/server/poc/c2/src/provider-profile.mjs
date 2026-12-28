import { canonicalDigest } from './canon.mjs'

export const PROFILE_POLICY_VERSION = 'c2-profile-v1'
const RETENTION_KEYS = ['inference', 'monitoring', 'abuse', 'cacheFiles']

// owner管理操作（C2-PoC-09）：DBの最新role・stoppedを確認してowner以外を拒否する
export async function insertProfileRevision(actor, record, body) {
  if (!actor?.pool) throw new Error('actor pool required')
  const u = (await actor.pool.query(`select role, stopped from siso.auth_user where id=$1`, [actor.id])).rows[0]
  if (!u || u.role !== 'owner' || u.stopped) {
    return { ok: false, code: 'OWNER_ONLY_OPERATION' }
  }
  const contentSha256 = canonicalDigest(body)
  const { rows } = await record.query(
    `insert into c2_poc.provider_profiles (profile_key, revision_no, body, content_sha256, created_by)
     values ($1, (select coalesce(max(revision_no),0)+1 from c2_poc.provider_profiles where profile_key=$1), $2::jsonb, $3, $4)
     returning id, profile_key, revision_no, content_sha256, body, created_by, created_at`,
    [body.profileKey, JSON.stringify(body), contentSha256, actor.id],
  )
  const row = rows[0]
  // 読み戻し時もjsonbのキー順変化を吸収して同じdigestになることを確認
  const rereadHash = canonicalDigest(row.body)
  return { ok: true, row, digestStableAcrossJsonb: rereadHash === contentSha256 }
}

export function publicProfileDto(row) {
  // 研究者向け表示用DTO（内部ID・secretRef・確認者の内部識別子などを必要に応じて絞る）
  return {
    profileKey: row.body.profileKey,
    revisionNo: row.revision_no,
    contentSha256: row.content_sha256,
    route: row.body.route,
    gatewayId: row.body.gateway?.id ?? null,
    finalProviderId: row.body.finalProvider?.id ?? null,
    modelId: row.body.modelId,
    reviewDueAtMs: row.body.reviewDueAtMs,
  }
}

function checkParty(label, party, req, nowMs, reasons, unverifiedFields) {
  if (!party) { reasons.push(`${label}_MISSING`); return }
  if (party.verified !== true) { reasons.push(`${label}_NOT_VERIFIED`); unverifiedFields.push(`${label}.verified`) }
  if (!Number.isSafeInteger(party.reviewDueAtMs) || party.reviewDueAtMs <= nowMs) reasons.push(`${label}_EXPIRED`)
  if (!party.verifiedBy || !Number.isSafeInteger(party.verifiedAtMs)) reasons.push(`${label}_EVIDENCE_ATTESTATION_MISSING`)
  if (!Array.isArray(party.evidenceUrls) || party.evidenceUrls.length === 0 || party.evidenceUrls.some((u) => typeof u !== 'string' || !u.startsWith('https://'))) {
    reasons.push(`${label}_EVIDENCE_URI_MISSING`)
  }
  for (const k of RETENTION_KEYS) {
    const v = party.retention?.[k]
    if (!v || v === 'unknown') { reasons.push(`${label}_RETENTION_UNKNOWN`); unverifiedFields.push(`${label}.retention.${k}`) }
  }
  if (party.trainingPolicy !== 'not-used') reasons.push(`${label}_TRAINING_NOT_ALLOWED`)
  // ZDR「対応」ではなく実際の有効化状態を確認する
  if (req.requireZdr && party.zdrEnabled !== true) reasons.push(`${label}_ZDR_NOT_ENABLED`)
  if (Array.isArray(req.requiredRegions) && req.requiredRegions.length) {
    if (!party.processingRegions?.some((r) => req.requiredRegions.includes(r))) reasons.push(`${label}_REGION_MISMATCH`)
  }
  // 機密区分が高いデータは保持ゼロを必須とする（例）
  if (req.dataClassification === 'highly-confidential' && party.retention?.inference !== 'zero') reasons.push(`${label}_RETENTION_INFERENCE_NOT_ZERO`)
}

export function evaluateProviderProfile(row, req, nowMs) {
  const reasons = []
  const unverifiedFields = []
  const body = row?.body
  if (!body) return { allowed: false, policyVersion: PROFILE_POLICY_VERSION, reasons: ['PROFILE_MISSING'], outcomeKind: 'unknown' }

  if (row.content_sha256 !== canonicalDigest(body)) reasons.push('PROFILE_CONTENT_DIGEST_MISMATCH')
  if (Array.isArray(body.unverifiedFields) && body.unverifiedFields.length) unverifiedFields.push(...body.unverifiedFields)
  if (!Number.isSafeInteger(body.reviewDueAtMs) || body.reviewDueAtMs <= nowMs) reasons.push('PROFILE_EXPIRED')
  if (!body.evidenceRefs?.length || body.evidenceRefs.some((e) => !e.uri)) reasons.push('PROFILE_CONTRACT_BASIS_MISSING')

  if (body.route === 'gateway') {
    checkParty('GATEWAY', body.gateway, req, nowMs, reasons, unverifiedFields)
  } else if (body.route === 'direct') {
    if (body.gateway !== null && body.gateway !== undefined) reasons.push('DIRECT_ROUTE_MUST_NOT_HAVE_GATEWAY')
  } else {
    reasons.push('ROUTE_UNKNOWN')
  }
  checkParty('FINAL_PROVIDER', body.finalProvider, req, nowMs, reasons, unverifiedFields)

  // Provider名・モデル名からの推測は行わず、登録済みの明示属性と要求の一致のみ判定
  if (req.endpointOrigin !== body.endpointOrigin) reasons.push('ENDPOINT_ORIGIN_MISMATCH')
  if (body.route === 'gateway' && req.endpointOrigin !== body.gateway?.origin) reasons.push('GATEWAY_ENDPOINT_ORIGIN_MISMATCH')
  if (body.route === 'direct' && req.endpointOrigin !== body.finalProvider?.origin) reasons.push('DIRECT_ENDPOINT_ORIGIN_MISMATCH')
  if (req.apiType !== body.apiType) reasons.push('API_TYPE_MISMATCH')
  if (req.modelId !== body.modelId) reasons.push('MODEL_ID_MISMATCH')
  if (!body.allowedPurposes?.includes(req.purpose)) reasons.push('PURPOSE_NOT_ALLOWED')
  if (!body.allowedDataClassifications?.includes(req.dataClassification)) reasons.push('DATA_CLASSIFICATION_NOT_ALLOWED')
  if (unverifiedFields.length) reasons.push('UNVERIFIED_FIELDS_PRESENT')
  if (!req.endpointOrigin || !/^https:\/\//.test(req.endpointOrigin) && req.allowInsecureLoopback !== true) reasons.push('ENDPOINT_MUST_BE_HTTPS')

  const uniqueReasons = [...new Set(reasons)]
  return {
    allowed: uniqueReasons.length === 0,
    policyVersion: PROFILE_POLICY_VERSION,
    profileRevisionId: row.id,
    profileRevisionNo: row.revision_no,
    contentSha256: row.content_sha256,
    reasons: uniqueReasons,
    outcomeKind: uniqueReasons.length ? (unverifiedFields.length || uniqueReasons.some((r) => r.includes('UNKNOWN')) ? 'unknown' : uniqueReasons.some((r) => r.includes('EXPIRED')) ? 'expired' : 'deny') : 'allow',
  }
}

export function checkReportedModel(profileBody, responseJsonModel) {
  if (typeof responseJsonModel !== 'string' || !responseJsonModel) {
    return { ok: false, code: 'REPORTED_MODEL_MISSING', expectedModel: profileBody.modelId, reportedModel: null }
  }
  if (responseJsonModel !== profileBody.modelId) {
    return { ok: false, code: 'RESPONSE_MODEL_MISMATCH', expectedModel: profileBody.modelId, reportedModel: responseJsonModel }
  }
  return { ok: true, code: 'MODEL_MATCH', expectedModel: profileBody.modelId, reportedModel: responseJsonModel }
}
