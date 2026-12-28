import { z } from 'zod'
import { C2_POLICY_VERSION } from './constants.ts'

// AI-H3 PDP（純粋判定・DB/時計/ネットワーク非依存）。PoC pdp.mjs の決定ロジックを移植。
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
] as const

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
export type H4OcrEvalDto = z.infer<typeof h4OcrEvalDtoSchema>
export type H4Region = z.infer<typeof h4RegionSchema>

// H4 目的別DTO: 内部オブジェクトの spread / omit を使わず許可スカラーのみを明示抽出する
export function buildH4OcrEvalDto(internalInput: {
  approvedPromptVersion: string
  regions: Array<{ id: string; page: number; rect: readonly number[]; text: string; imageBase64: string }>
}): H4OcrEvalDto {
  const candidate = {
    schemaVersion: 1 as const,
    purpose: 'ocr_evaluate' as const,
    promptVersion: internalInput.approvedPromptVersion,
    regions: internalInput.regions.map(r => ({
      id: String(r.id),
      page: Number(r.page),
      rect: [Number(r.rect[0]), Number(r.rect[1]), Number(r.rect[2]), Number(r.rect[3])] as [number, number, number, number],
      text: String(r.text),
      imageBase64: String(r.imageBase64),
    })),
  }
  return h4OcrEvalDtoSchema.parse(candidate)
}

export const H5_DETECTOR_VERSION = 'c2-local-pattern-v1'
export type H5Result = {
  detectorVersion: string
  outcome: 'deny' | 'pass'
  findings: Array<{ regionId: string; type: string; start: number; end: number; disposition: string; detectorVersion: string }>
}

// H5 最小ローカル検査（機密らしき文字列の位置と種別のみ返し、一致文字列自体は保存しない）
export function localInspectH5(dto: H4OcrEvalDto): H5Result {
  const findings: H5Result['findings'] = []
  for (const region of dto.regions) {
    const re = /(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{16,}|AKIA[0-9A-Z]{16})/g
    let m: RegExpExecArray | null
    while ((m = re.exec(region.text)) !== null) {
      findings.push({
        regionId: region.id, type: 'credential', start: m.index, end: m.index + m[0].length,
        disposition: 'deny-transfer', detectorVersion: H5_DETECTOR_VERSION,
      })
    }
  }
  return {
    detectorVersion: H5_DETECTOR_VERSION,
    outcome: findings.some(f => f.disposition === 'deny-transfer') ? 'deny' : 'pass',
    findings,
  }
}

export type RightsPdpInput = {
  effect?: string
  graphInvalid?: boolean
  hasConflict?: boolean
  hasMissingEvidence?: boolean
  hasExpired?: boolean
} | null | undefined

export type ProviderPdpInput = {
  profileVerified: boolean
  endpointOrigin: string
  modelId: string
  reviewDueAtMs: number
  retentionPolicy: string
  trainingPolicy: string
  zdrRequired: boolean
  zdrEnabled: boolean
  processingRegions: string[]
  requiredRegions: string[]
  allowedPurposes: string[]
  gateway: { id: string; verified: boolean }
  finalProvider: { id: string; verified: boolean }
}

export type PdpContext = {
  policyVersion?: string
  authz?: { canView?: boolean; canRequestExternalAi?: boolean }
  rights?: RightsPdpInput
  provider?: ProviderPdpInput | null
  dataClassification?: { visibility?: string; confidentiality?: string; externalTransfer?: string; personalData?: string }
  requestedEndpointOrigin?: string
  requestedModel?: string
  purpose?: string
  h5Outcome?: string
  estimatedCostCents?: number
  priceRevision?: string
  budgetAvailable?: boolean
  payloadDigest?: string
  expectedPayloadDigest?: string
  previewExpired?: boolean
  evaluatedAtMs: number
}

export type PdpOutcomeKind = 'allow' | 'deny' | 'unknown' | 'expired' | 'conflict' | 'missing' | 'mismatch' | 'exception'
export type PdpResult = { policyVersion: string; allowed: boolean; outcomeKind: PdpOutcomeKind; reasons: string[] }

export function evaluatePdpRaw(context: PdpContext): PdpResult {
  const reasons: string[] = []
  let outcomeKind: PdpOutcomeKind = 'allow'
  const fail = (kind: PdpOutcomeKind, code: string) => { outcomeKind = kind; reasons.push(code) }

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
    else if (context.dataClassification?.confidentiality === 'highly-confidential' && p.retentionPolicy !== 'zero-retention') fail('deny', 'RETENTION_POLICY_INCOMPATIBLE')
    if (p.trainingPolicy !== 'not-used') fail('deny', 'TRAINING_POLICY_INCOMPATIBLE')
    if (p.zdrRequired === true && p.zdrEnabled !== true) fail('deny', 'UNSATISFIED_CONDITION')
    if (Array.isArray(p.requiredRegions) && p.requiredRegions.length && !p.processingRegions?.some(r => p.requiredRegions.includes(r))) fail('deny', 'PROCESSING_REGION_INCOMPATIBLE')
    if (context.requestedEndpointOrigin !== p.endpointOrigin || context.requestedModel !== p.modelId) fail('mismatch', 'UNSATISFIED_CONDITION')
    if (!p.allowedPurposes?.includes(context.purpose ?? '')) fail('deny', 'UNSATISFIED_CONDITION')
  }

  if (context.dataClassification?.externalTransfer === 'denied') fail('deny', 'TRANSFER_PROHIBITED')
  else if (context.dataClassification?.externalTransfer === 'unknown' || context.dataClassification?.personalData === 'unknown') fail('unknown', 'TRANSFER_PERMISSION_UNKNOWN')

  if (context.h5Outcome !== 'pass') fail('deny', 'UNSATISFIED_CONDITION')
  if (!Number.isSafeInteger(context.estimatedCostCents) || (context.estimatedCostCents ?? 0) <= 0 || !context.priceRevision) fail('unknown', 'PRICE_UNKNOWN')
  if (context.budgetAvailable === false) fail('deny', 'UNSATISFIED_CONDITION')
  if (!context.payloadDigest || context.expectedPayloadDigest !== context.payloadDigest) fail('mismatch', 'PAYLOAD_DIGEST_MISMATCH')
  if (context.previewExpired === true) fail('expired', 'RIGHTS_REVISION_EXPIRED')

  const normalizedKind = outcomeKind as PdpOutcomeKind
  return {
    policyVersion: context.policyVersion || C2_POLICY_VERSION,
    allowed: normalizedKind === 'allow',
    outcomeKind: normalizedKind,
    reasons: [...new Set(reasons)].sort(),
  }
}

export function evaluatePdp(context: PdpContext): PdpResult {
  try {
    return evaluatePdpRaw(context)
  } catch {
    return { policyVersion: C2_POLICY_VERSION, allowed: false, outcomeKind: 'exception', reasons: ['POLICY_EVALUATION_FAILED'] }
  }
}
