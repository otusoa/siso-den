import { canonicalDigest } from './canon.ts'
import { C2_PROFILE_POLICY_VERSION } from './constants.ts'
import { providerProfileBodySchema, type ProviderProfileBody } from '@siso-den/shared'
import type { Pool } from 'pg'
import type { Actor } from '../auth/auth.ts'
import type { ProviderPdpInput } from './pdp.ts'
import { withTx, type Queryable } from './tx.ts'

const RETENTION_KEYS = ['inference', 'monitoring', 'abuse', 'cacheFiles'] as const
type Party = NonNullable<ProviderProfileBody['gateway']>

export type ProfileRow = {
  id: string
  profile_key: string
  revision_no: number
  body: ProviderProfileBody
  content_sha256: string
}

export type ProfileEvalRequest = {
  endpointOrigin: string
  apiType: string
  modelId: string
  purpose: string
  dataClassification: string
  requireZdr: boolean
  requiredRegions: string[]
  allowInsecureLoopback?: boolean
}

// Preview・Confirm・Worker・Guarded Fetch で共通の判定要求（評価条件のズレを防ぐ）
export function profileEvalRequestFor(b: ProviderProfileBody, purpose = 'ocr_evaluate'): ProfileEvalRequest {
  return {
    endpointOrigin: b.endpointOrigin,
    apiType: b.apiType,
    modelId: b.modelId,
    purpose,
    dataClassification: 'normal',
    requireZdr: true,
    requiredRegions: [],
  }
}

function checkParty(label: string, party: Party | null | undefined, req: ProfileEvalRequest, nowMs: number, reasons: string[], unverifiedFields: string[]) {
  if (!party) { reasons.push(`${label}_MISSING`); return }
  if (party.verified !== true) { reasons.push(`${label}_NOT_VERIFIED`); unverifiedFields.push(`${label}.verified`) }
  if (!Number.isSafeInteger(party.reviewDueAtMs) || party.reviewDueAtMs <= nowMs) reasons.push(`${label}_EXPIRED`)
  if (!party.verifiedBy || !Number.isSafeInteger(party.verifiedAtMs)) reasons.push(`${label}_EVIDENCE_ATTESTATION_MISSING`)
  if (!Array.isArray(party.evidenceUrls) || party.evidenceUrls.length === 0 || party.evidenceUrls.some(u => typeof u !== 'string' || !u.startsWith('https://'))) {
    reasons.push(`${label}_EVIDENCE_URI_MISSING`)
  }
  for (const k of RETENTION_KEYS) {
    const v = party.retention?.[k]
    if (!v || v === 'unknown') { reasons.push(`${label}_RETENTION_UNKNOWN`); unverifiedFields.push(`${label}.retention.${k}`) }
  }
  if (party.trainingPolicy !== 'not-used') reasons.push(`${label}_TRAINING_NOT_ALLOWED`)
  if (req.requireZdr && party.zdrEnabled !== true) reasons.push(`${label}_ZDR_NOT_ENABLED`)
  if (Array.isArray(req.requiredRegions) && req.requiredRegions.length) {
    if (!party.processingRegions?.some(r => req.requiredRegions.includes(r))) reasons.push(`${label}_REGION_MISMATCH`)
  }
  if (req.dataClassification === 'highly-confidential' && party.retention?.inference !== 'zero') reasons.push(`${label}_RETENTION_INFERENCE_NOT_ZERO`)
}

export function evaluateProviderProfile(row: ProfileRow | null | undefined, req: ProfileEvalRequest, nowMs: number) {
  const reasons: string[] = []
  const unverifiedFields: string[] = []
  const body = row?.body
  if (!row || !body) return { allowed: false, policyVersion: C2_PROFILE_POLICY_VERSION, reasons: ['PROFILE_MISSING'], outcomeKind: 'unknown' }

  if (row.content_sha256 !== canonicalDigest(body)) reasons.push('PROFILE_CONTENT_DIGEST_MISMATCH')
  if (Array.isArray(body.unverifiedFields) && body.unverifiedFields.length) unverifiedFields.push(...body.unverifiedFields)
  if (!Number.isSafeInteger(body.reviewDueAtMs) || body.reviewDueAtMs <= nowMs) reasons.push('PROFILE_EXPIRED')
  if (!body.evidenceRefs?.length || body.evidenceRefs.some(e => !e.uri)) reasons.push('PROFILE_CONTRACT_BASIS_MISSING')

  if (body.route === 'gateway') {
    checkParty('GATEWAY', body.gateway, req, nowMs, reasons, unverifiedFields)
  } else if (body.route === 'direct') {
    if (body.gateway !== null && body.gateway !== undefined) reasons.push('DIRECT_ROUTE_MUST_NOT_HAVE_GATEWAY')
  } else {
    reasons.push('ROUTE_UNKNOWN')
  }
  checkParty('FINAL_PROVIDER', body.finalProvider, req, nowMs, reasons, unverifiedFields)

  if (req.endpointOrigin !== body.endpointOrigin) reasons.push('ENDPOINT_ORIGIN_MISMATCH')
  if (body.route === 'gateway' && req.endpointOrigin !== body.gateway?.origin) reasons.push('GATEWAY_ENDPOINT_ORIGIN_MISMATCH')
  if (body.route === 'direct' && req.endpointOrigin !== body.finalProvider?.origin) reasons.push('DIRECT_ENDPOINT_ORIGIN_MISMATCH')
  if (req.apiType !== body.apiType) reasons.push('API_TYPE_MISMATCH')
  if (req.modelId !== body.modelId) reasons.push('MODEL_ID_MISMATCH')
  if (!body.allowedPurposes?.includes(req.purpose as 'ocr_evaluate')) reasons.push('PURPOSE_NOT_ALLOWED')
  if (!body.allowedDataClassifications?.includes(req.dataClassification as 'normal')) reasons.push('DATA_CLASSIFICATION_NOT_ALLOWED')
  if (unverifiedFields.length) reasons.push('UNVERIFIED_FIELDS_PRESENT')
  if (!req.endpointOrigin || (!req.endpointOrigin.startsWith('https://') && req.allowInsecureLoopback !== true)) reasons.push('ENDPOINT_MUST_BE_HTTPS')

  const uniqueReasons = [...new Set(reasons)]
  return {
    allowed: uniqueReasons.length === 0,
    policyVersion: C2_PROFILE_POLICY_VERSION,
    profileRevisionId: row.id,
    profileRevisionNo: row.revision_no,
    contentSha256: row.content_sha256,
    reasons: uniqueReasons,
    outcomeKind: uniqueReasons.length ? (unverifiedFields.length || uniqueReasons.some(r => r.includes('UNKNOWN')) ? 'unknown' : uniqueReasons.some(r => r.includes('EXPIRED')) ? 'expired' : 'deny') : 'allow',
  }
}

// Provider Profile の body から PDP 用の provider コンテキストを組み立てる（PoCと同一写像）
export function profileBodyToPdpProvider(b: ProviderProfileBody): ProviderPdpInput {
  const dueCandidates = [b.reviewDueAtMs, b.finalProvider?.reviewDueAtMs, ...(b.route === 'gateway' ? [b.gateway?.reviewDueAtMs] : [])].filter((x): x is number => Number.isSafeInteger(x))
  return {
    profileVerified: Array.isArray(b.unverifiedFields) && b.unverifiedFields.length === 0,
    endpointOrigin: b.endpointOrigin,
    modelId: b.modelId,
    reviewDueAtMs: dueCandidates.length ? Math.min(...dueCandidates) : 0,
    retentionPolicy: b.finalProvider?.retention?.inference === 'zero' ? 'zero-retention' : 'limited-retention',
    trainingPolicy: b.finalProvider?.trainingPolicy || 'unknown',
    zdrRequired: true,
    zdrEnabled: b.finalProvider?.zdrEnabled === true && (b.route !== 'gateway' || b.gateway?.zdrEnabled === true),
    processingRegions: b.finalProvider?.processingRegions || [],
    requiredRegions: [],
    allowedPurposes: b.allowedPurposes || [],
    gateway: { id: b.gateway?.id || 'none', verified: b.route === 'direct' ? true : b.gateway?.verified === true },
    finalProvider: { id: b.finalProvider?.id || 'none', verified: b.finalProvider?.verified === true },
  }
}

// 応答 model の照合（Adapterの要求モデルそのまま返す問題の回避。不一致時は成果確定せず実費は記録）
export function checkReportedModel(profileBody: ProviderProfileBody, responseJsonModel: unknown) {
  if (typeof responseJsonModel !== 'string' || !responseJsonModel) {
    return { ok: false, code: 'REPORTED_MODEL_MISSING', expectedModel: profileBody.modelId, reportedModel: null }
  }
  if (responseJsonModel !== profileBody.modelId) {
    return { ok: false, code: 'RESPONSE_MODEL_MISMATCH', expectedModel: profileBody.modelId, reportedModel: responseJsonModel }
  }
  return { ok: true, code: 'MODEL_MATCH', expectedModel: profileBody.modelId, reportedModel: responseJsonModel }
}

// 公開DTO: secretRef・根拠の内部管理情報を返さない（PoC publicProfileDto 準拠）
export function publicProfileDto(row: ProfileRow) {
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

export async function registerProviderProfileRevision(
  pool: Pool,
  actor: Actor,
  rawBody: unknown,
): Promise<{ status: number; code?: string; profile?: ReturnType<typeof publicProfileDto> }> {
  const parsed = providerProfileBodySchema.safeParse(rawBody)
  if (!parsed.success) return { status: 400, code: 'INVALID_PROFILE_BODY' }
  const body = parsed.data
  return withTx(pool, async (tx) => {
    const u = (await tx.query(`select role, stopped from siso.auth_user where id=$1 for share`, [actor.id])).rows[0] as { role: string; stopped: boolean } | undefined
    if (!u || u.role !== 'owner' || u.stopped) return { status: 403, code: 'OWNER_ONLY_OPERATION' }
    if (body.route === 'gateway' && !body.gateway) return { status: 400, code: 'GATEWAY_REQUIRED' }

    await tx.query(`select pg_advisory_xact_lock(73971, hashtext($1))`, [body.profileKey])
    const contentSha256 = canonicalDigest(body)
    const row = (await tx.query(
      `insert into siso.provider_profile_revisions (profile_key, revision_no, body, content_sha256, created_by)
       values ($1, (select coalesce(max(revision_no),0)+1 from siso.provider_profile_revisions where profile_key=$1), $2::jsonb, $3, $4)
       returning id, profile_key, revision_no, body, content_sha256`,
      [body.profileKey, JSON.stringify(body), contentSha256, actor.id],
    )).rows[0] as ProfileRow
    if (canonicalDigest(row.body) !== contentSha256) throw new Error('profile_digest_not_stable_across_jsonb')
    return { status: 201, profile: publicProfileDto(row) }
  })
}

export async function latestProfileRevision(queryable: Queryable, profileKey: string): Promise<ProfileRow | null> {
  const row = (await queryable.query(
    `select id, profile_key, revision_no, body, content_sha256 from siso.provider_profile_revisions
     where profile_key=$1 order by revision_no desc limit 1`,
    [profileKey],
  )).rows[0]
  return (row as ProfileRow | undefined) ?? null
}

export async function listLatestProfiles(queryable: Queryable) {
  const rows = (await queryable.query(
    `select distinct on (profile_key) id, profile_key, revision_no, body, content_sha256
     from siso.provider_profile_revisions order by profile_key, revision_no desc`,
  )).rows as ProfileRow[]
  return rows.map(publicProfileDto)
}
