import { z } from 'zod'
import { canonicalize } from './canon.mjs'

export const POLICY_VERSION = 'c2-poc-pdp-v1'

export const DENIAL_REASONS = [
  'AUTHZ_DENIED',
  'TRANSFER_PROHIBITED',
  'TRANSFER_PERMISSION_UNKNOWN',
  'RIGHTS_REVISION_EXPIRED',
  'RIGHTS_EVIDENCE_MISSING',
  'RIGHTS_REVISION_CONFLICT',
  'DERIVATION_CYCLE_OR_MISSING',
  'PROVIDER_NOT_VERIFIED',
  'PROVIDER_PROFILE_EXPIRED',
  'TRAINING_POLICY_INCOMPATIBLE',
  'RETENTION_POLICY_INCOMPATIBLE',
  'PROCESSING_REGION_INCOMPATIBLE',
  'UNSATISFIED_CONDITION',
  'PRICE_UNKNOWN',
  'PAYLOAD_DIGEST_MISMATCH',
  'POLICY_EVALUATION_FAILED',
]

// H4 目的別DTO（ocr_evaluate専用）。許可リスト項目のみを新規構築し、未知項目はstrict schemaで拒否する。
export const h4RegionSchema = z.strictObject({
  id: z.string().min(1).max(80),
  page: z.number().int().positive(),
  rect: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative(), z.number().int().positive(), z.number().int().positive()]),
  text: z.string(),
  imageBase64: z.base64(),
})
export const h4OcrEvalDtoSchema = z.strictObject({
  schemaVersion: z.literal(1),
  purpose: z.literal('ocr_evaluate'),
  promptVersion: z.string().min(1).max(80),
  regions: z.array(h4RegionSchema).min(1).max(50),
})

export function buildH4OcrEvalDto(internalInput) {
  // 内部オブジェクトのspreadやomitを使わず、必要なスカラーのみを明示抽出する
  const candidate = {
    schemaVersion: 1,
    purpose: 'ocr_evaluate',
    promptVersion: internalInput.approvedPromptVersion,
    regions: internalInput.regions.map((r) => ({
      id: String(r.id),
      page: Number(r.page),
      rect: [r.rect[0], r.rect[1], r.rect[2], r.rect[3]],
      text: String(r.text),
      imageBase64: String(r.imageBase64),
    })),
  }
  return h4OcrEvalDtoSchema.parse(candidate)
}

// H5 最小ローカル検査（認証情報らしき文字列のみを検出。位置と種別のみ返し、一致した機密文字列を保存しない）
export const H5_DETECTOR_VERSION = 'c2-local-pattern-v1'
export function localInspectH5(dto) {
  const findings = []
  for (const region of dto.regions) {
    const re = /(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{16,}|AKIA[0-9A-Z]{16})/g
    let m
    while ((m = re.exec(region.text)) !== null) {
      findings.push({ regionId: region.id, type: 'credential', start: m.index, end: m.index + m[0].length, disposition: 'deny-transfer', detectorVersion: H5_DETECTOR_VERSION })
    }
  }
  return { detectorVersion: H5_DETECTOR_VERSION, outcome: findings.some((f) => f.disposition === 'deny-transfer') ? 'deny' : 'pass', findings }
}

// 純粋PDP：context内の時刻・属性のみで判定し、時計・DB・乱数・ネットワークにアクセスしない。
// 戻り値の outcomeKind は allow / deny(prohibit) / unknown / expired / conflict / missing / mismatch を区別する。
export function evaluatePdpRaw(context) {
  const reasons = []
  let outcomeKind = 'allow'
  const fail = (kind, code) => { outcomeKind = kind; reasons.push(code) }

  if (!context.authz || context.authz.canView !== true || context.authz.canRequestExternalAi !== true) fail('deny', 'AUTHZ_DENIED')

  const rights = context.rights
  if (!rights || rights.graphInvalid === true) fail('missing', 'DERIVATION_CYCLE_OR_MISSING')
  else {
    if (rights.hasConflict) fail('conflict', 'RIGHTS_REVISION_CONFLICT')
    if (rights.hasMissingEvidence) fail('missing', 'RIGHTS_EVIDENCE_MISSING')
    if (rights.hasExpired) fail('expired', 'RIGHTS_REVISION_EXPIRED')
    if (rights.effect === 'prohibit') fail('deny', 'TRANSFER_PROHIBITED')
    else if (rights.effect !== 'permit') fail('unknown', 'TRANSFER_PERMISSION_UNKNOWN')
  }

  const p = context.provider
  if (!p || p.profileVerified !== true || !p.gateway || !p.finalProvider || p.gateway.verified !== true || p.finalProvider.verified !== true) {
    fail('unknown', 'PROVIDER_NOT_VERIFIED')
  } else {
    if (!p.reviewDueAtMs || p.reviewDueAtMs <= context.evaluatedAtMs) fail('expired', 'PROVIDER_PROFILE_EXPIRED')
    if (p.retentionPolicy === 'unknown' || p.retentionPolicy === 'unverified') fail('unknown', 'RETENTION_POLICY_INCOMPATIBLE')
    else if (context.dataClassification.confidentiality === 'highly-confidential' && p.retentionPolicy !== 'zero-retention') fail('deny', 'RETENTION_POLICY_INCOMPATIBLE')
    if (p.trainingPolicy !== 'not-used') fail('deny', 'TRAINING_POLICY_INCOMPATIBLE')
    if (p.zdrRequired === true && p.zdrEnabled !== true) fail('deny', 'UNSATISFIED_CONDITION')
    if (Array.isArray(p.requiredRegions) && p.requiredRegions.length && !p.processingRegions?.some((r) => p.requiredRegions.includes(r))) fail('deny', 'PROCESSING_REGION_INCOMPATIBLE')
    if (context.requestedEndpointOrigin !== p.endpointOrigin || context.requestedModel !== p.modelId) fail('mismatch', 'UNSATISFIED_CONDITION')
    if (!p.allowedPurposes?.includes(context.purpose)) fail('deny', 'UNSATISFIED_CONDITION')
  }

  if (context.dataClassification.externalTransfer === 'denied') fail('deny', 'TRANSFER_PROHIBITED')
  else if (context.dataClassification.externalTransfer === 'unknown' || context.dataClassification.personalData === 'unknown') fail('unknown', 'TRANSFER_PERMISSION_UNKNOWN')

  if (context.h5Outcome !== 'pass') fail('deny', 'UNSATISFIED_CONDITION')
  if (!Number.isSafeInteger(context.estimatedCostCents) || context.estimatedCostCents <= 0 || !context.priceRevision) fail('unknown', 'PRICE_UNKNOWN')
  if (context.budgetAvailable === false) fail('deny', 'UNSATISFIED_CONDITION')
  if (!context.payloadDigest || context.expectedPayloadDigest !== context.payloadDigest) fail('mismatch', 'PAYLOAD_DIGEST_MISMATCH')
  if (context.previewExpired === true) fail('expired', 'RIGHTS_REVISION_EXPIRED')

  return {
    policyVersion: context.policyVersion || POLICY_VERSION,
    allowed: outcomeKind === 'allow',
    outcomeKind: outcomeKind === 'deny' ? 'deny' : outcomeKind,
    reasons: [...new Set(reasons)].sort(),
  }
}

export function evaluatePdp(context) {
  try {
    return evaluatePdpRaw(context)
  } catch {
    // 例外・型欠落もFail-Closed。例外詳細文字列や本文を外へ出さず理由コードだけを返す
    return { policyVersion: POLICY_VERSION, allowed: false, outcomeKind: 'exception', reasons: ['POLICY_EVALUATION_FAILED'] }
  }
}

export function contextDigest(context) {
  return canonicalize(context).length > 0 ? undefined : undefined
}
