import { z } from 'zod'

export const healthSchema = z.object({ status: z.literal('ok') })
export type Health = z.infer<typeof healthSchema>

// ---- 垂直スライス契約（詳細設計 §3・機能1〜2） ----

export const sourceVisibilitySchema = z.enum(['member', 'researcher', 'owner'])
export type SourceVisibility = z.infer<typeof sourceVisibilitySchema>

export const revisionMetadataSchema = z.record(z.string(), z.unknown())
export type RevisionMetadata = z.infer<typeof revisionMetadataSchema>

// 機能1: 史料登録 POST /api/sources
export const createSourceRequestSchema = z.object({
  title: z.string().trim().min(1).max(200),
  visibility: sourceVisibilitySchema.default('researcher'),
  initialMetadata: revisionMetadataSchema.optional(),
}).strict()
export type CreateSourceRequest = z.infer<typeof createSourceRequestSchema>

export const sourceDtoSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  visibility: sourceVisibilitySchema,
  currentVersion: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type SourceDto = z.infer<typeof sourceDtoSchema>
export const listSourcesDtoSchema = z.object({ sources: z.array(sourceDtoSchema) })

// 機能2: 原典ファイル POST /api/sources/:id/originals（multipart: file + version）
export const originalFileDtoSchema = z.object({
  id: z.uuid(),
  sourceId: z.number().int(),
  version: z.number().int(),
  filename: z.string(),
  size: z.number().int().nonnegative(),
  sha256: z.string().length(64),
  mimeType: z.string(),
  createdAt: z.string(),
})
export type OriginalFileDto = z.infer<typeof originalFileDtoSchema>
export const listOriginalFilesDtoSchema = z.object({ originals: z.array(originalFileDtoSchema) })
export const MAX_ORIGINAL_BYTES = 512 * 1024 * 1024

// 機能3: 原文閲覧 GET /api/sources/:id/revisions/:version
export const revisionDtoSchema = z.object({
  sourceId: z.number().int(),
  version: z.number().int(),
  body: z.string(),
  metadata: revisionMetadataSchema,
  createdAt: z.string(),
})
export type RevisionDto = z.infer<typeof revisionDtoSchema>

// 共通エラー形式（機密情報を含めない・INT-E）
export const apiErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
})
export type ApiError = z.infer<typeof apiErrorSchema>

// ---- 垂直スライス契約（詳細設計 §3.4・機能4 OCR） ----

export const runStatusSchema = z.enum([
  'pending', 'running', 'awaiting_review', 'succeeded', 'failed', 'unknown', 'cancelled',
])
export type RunStatus = z.infer<typeof runStatusSchema>

// POST /api/sources/:id/runs（OCRの手動起点。ページ範囲は両方指定か両方省略）
export const createOcrRunRequestSchema = z.object({
  kind: z.literal('ocr'),
  inputVersion: z.number().int().positive(),
  originalFileId: z.uuid(),
  pageFrom: z.number().int().min(1).optional(),
  pageTo: z.number().int().min(1).optional(),
}).strict().refine(
  (value) => (value.pageFrom === undefined) === (value.pageTo === undefined)
    && (value.pageFrom === undefined || value.pageTo === undefined || value.pageFrom <= value.pageTo),
  { message: 'pageFrom と pageTo はセットで指定し、pageFrom <= pageTo とします' },
)
export type CreateOcrRunRequest = z.infer<typeof createOcrRunRequestSchema>

export const runDtoSchema = z.object({
  id: z.uuid(),
  kind: z.string(),
  sourceId: z.number().int(),
  inputVersion: z.number().int(),
  originalFileId: z.uuid().nullable(),
  pageFrom: z.number().int().nullable(),
  pageTo: z.number().int().nullable(),
  status: runStatusSchema,
  progressCurrent: z.number().int().nullable().optional(),
  progressTotal: z.number().int().nullable().optional(),
  createdBy: z.string(),
  createdAt: z.string(),
  finalizedAt: z.string().nullable(),
})
export type RunDto = z.infer<typeof runDtoSchema>

export const runAttemptDtoSchema = z.object({
  id: z.uuid(),
  seq: z.number().int(),
  provider: z.string(),
  outcome: z.string(),
  result: z.string().nullable(),
  createdAt: z.string(),
})
export type RunAttemptDto = z.infer<typeof runAttemptDtoSchema>

export const runDetailDtoSchema = runDtoSchema.extend({
  attempts: z.array(runAttemptDtoSchema),
})
export type RunDetailDto = z.infer<typeof runDetailDtoSchema>

// 史料詳細のOCR実行状態復元用（GET /api/sources/:id/runs）。Runを正本とし、失敗コードは機械判読コードのみ返す。
export const ocrRunSummaryDtoSchema = runDtoSchema.extend({
  failureCode: z.string().nullable(),
  attempts: z.array(runAttemptDtoSchema),
  rawArtifactId: z.uuid().nullable(),
  altoArtifactId: z.uuid().nullable(),
  hasArtifacts: z.boolean(),
})
export type OcrRunSummaryDto = z.infer<typeof ocrRunSummaryDtoSchema>
export const listOcrRunsDtoSchema = z.object({ runs: z.array(ocrRunSummaryDtoSchema) })

export const artifactKindSchema = z.enum([
  'ocr_raw', 'ocr_alto', 'ocr_revised', 'ocr_confirmed', 'translation', 'terminology',
])
export const artifactDtoSchema = z.object({
  id: z.uuid(),
  runId: z.uuid().nullable(),
  sourceId: z.number().int(),
  outputVersion: z.number().int(),
  seq: z.number().int(),
  kind: z.string(),
  body: z.record(z.string(), z.unknown()),
  adopted: z.boolean(),
  createdAt: z.string(),
  // 機能5の来歴・一覧表示用の要約（機密の内部ユーザーIDは含めない・AUTH-F）
  origin: z.string().nullable().optional(),
  parentArtifactId: z.uuid().nullable().optional(),
  baseArtifactId: z.uuid().optional(),
  isOwn: z.boolean().optional(),
  headArtifactId: z.uuid().nullable().optional(),
  originalFileId: z.uuid().nullable().optional(),
  pageFrom: z.number().int().nullable().optional(),
  pageTo: z.number().int().nullable().optional(),
  inputVersion: z.number().int().nullable().optional(),
  engineVersion: z.string().nullable().optional(),
})
export type ArtifactDto = z.infer<typeof artifactDtoSchema>

export const listArtifactsDtoSchema = z.object({ artifacts: z.array(artifactDtoSchema) })

// 機能5: 校訂の履歴一覧と詳細
export const artifactDetailDtoSchema = z.object({
  artifact: artifactDtoSchema,
  editorial: z.object({
    headArtifactId: z.uuid().nullable(),
    versions: z.array(z.object({
      id: z.uuid(),
      parentArtifactId: z.uuid().nullable(),
      origin: z.string().nullable(),
      createdAt: z.string(),
      adopted: z.boolean(),
      isOwn: z.boolean(),
    })),
    adoptions: z.array(z.object({
      artifactId: z.uuid(),
      version: z.number().int(),
      createdAt: z.string(),
    })),
  }),
})
export type ArtifactDetailDto = z.infer<typeof artifactDetailDtoSchema>

// ルビ・割注・縦中横の付与範囲（text 内の UTF-16 コードユニット位置 [start, end)）。本文テキスト自体には混入させない
export const editorialMarkSchema = z.strictObject({
  type: z.enum(['ruby', 'warichu', 'tcy']),
  start: z.number().int().min(0).max(1_000_000),
  end: z.number().int().min(0).max(1_000_000),
  rt: z.string().max(500).optional(),
})
export type EditorialMark = z.infer<typeof editorialMarkSchema>

// 校訂保存: text には .trim() や正規化を一切掛けない（AI-G8-P03: 改行・空白・異体字を保存値のまま保つ）
// marks は任意の組版注釈で、省略時は従来どおり text 系フィールドのみの body になる
export const createEditorialRevisionRequestSchema = z.strictObject({
  text: z.string().max(1_000_000),
  baseVersionId: z.uuid().nullable(),
  marks: z.array(editorialMarkSchema).max(200_000).optional(),
})
export type CreateEditorialRevisionRequest = z.infer<typeof createEditorialRevisionRequestSchema>

export const adoptArtifactRequestSchema = z.strictObject({
  expectedSourceVersion: z.number().int().min(1),
})
export type AdoptArtifactRequest = z.infer<typeof adoptArtifactRequestSchema>

export const adoptArtifactResponseSchema = z.object({
  revision: revisionDtoSchema,
  adoption: z.object({
    artifactId: z.uuid(),
    version: z.number().int(),
    createdAt: z.string(),
  }),
})
export type AdoptArtifactResponse = z.infer<typeof adoptArtifactResponseSchema>

// ---- OCR品質評価（OCR-QA-07 製品統合・評価専用の読み取りAPI契約） ----
// 画像Base64やAttempt内の送信前記録は公開DTOに含めない。

export const evaluationRectSchema = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().positive(),
  z.number().int().positive(),
])

export const evaluationTargetRequestSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional(),
  page: z.number().int().positive(),
  lineId: z.string().min(1).optional(),
  rect: evaluationRectSchema.optional(),
}).refine(value => (value.lineId === undefined) !== (value.rect === undefined), {
  message: 'lineId または rect のどちらか一方を指定してください',
})

// 起動時に受け付けるのはID・ページ・座標指定のみ。画像やOCR文字列はサーバーが原典とALTOから生成する。
export const createEvaluationRunRequestSchema = z.strictObject({
  inputVersion: z.number().int().positive(),
  originalFileId: z.uuid().optional(),
  ocrRunId: z.uuid(),
  altoArtifactId: z.uuid().optional(),
  display: z.enum(['markers', 'outline']).default('markers'),
  paddingX: z.number().int().min(0).max(200).default(24),
  paddingY: z.number().int().min(0).max(200).default(12),
  targets: z.array(evaluationTargetRequestSchema).min(1).max(50),
})
export type CreateEvaluationRunRequest = z.infer<typeof createEvaluationRunRequestSchema>

export const evaluationInputPreviewSchema = z.object({
  regions: z.array(z.object({
    id: z.string(),
    page: z.number(),
    rect: evaluationRectSchema,
    text: z.string(),
  })),
})

export const publicEvaluationRegionSchema = z.object({
  id: z.string(),
  page: z.number().int(),
  lineId: z.string().optional(),
  altoBox: evaluationRectSchema.optional(),
  rect: evaluationRectSchema,
  text: z.string(),
  textSha256: z.string(),
  imageSha256: z.string(),
  imageWidth: z.number().int(),
  imageHeight: z.number().int(),
  cropOrigin: z.tuple([z.number().int(), z.number().int()]),
  cropSize: z.tuple([z.number().int(), z.number().int()]),
  gutter: z.number().int(),
  pageFromImageOffset: z.tuple([z.number().int(), z.number().int()]),
  cropTargetRect: evaluationRectSchema,
})
export const publicEvaluationManifestSchema = z.object({
  manifestVersion: z.literal(1),
  promptVersion: z.string(),
  sourceId: z.number().int(),
  inputVersion: z.number().int(),
  originalFileId: z.uuid(),
  originalSha256: z.string(),
  ocrRunId: z.uuid(),
  rawArtifactId: z.uuid(),
  rawBodySha256: z.string(),
  altoArtifactId: z.uuid(),
  altoBodySha256: z.string(),
  budgetId: z.uuid(),
  display: z.enum(['markers', 'outline']),
  paddingX: z.number().int(),
  paddingY: z.number().int(),
  coordinateBasis: z.literal('rendered_page_pixels'),
  pages: z.array(z.object({
    page: z.number().int(),
    width: z.number().int(),
    height: z.number().int(),
    pageSizePoints: z.tuple([z.number(), z.number()]),
    rotation: z.number().int(),
    renderScale: z.number(),
    effectiveDpi: z.number(),
  })),
  payloadHash: z.string(),
  regions: z.array(publicEvaluationRegionSchema),
})
export type PublicEvaluationManifestDto = z.infer<typeof publicEvaluationManifestSchema>

export const evaluationAttemptSummarySchema = z.object({
  id: z.uuid(),
  seq: z.number().int(),
  provider: z.string(),
  outcome: z.string(),
  usageUnits: z.number().int(),
  costCents: z.number().int(),
  createdAt: z.string(),
})
export const evaluationRunDetailDtoSchema = z.object({
  run: runDtoSchema,
  manifest: publicEvaluationManifestSchema.nullable(),
  attempts: z.array(evaluationAttemptSummarySchema),
  evaluationArtifactIds: z.array(z.uuid()),
  failureCode: z.string().nullable(),
})
export type EvaluationRunDetailDto = z.infer<typeof evaluationRunDetailDtoSchema>

export const evaluationHistoryDtoSchema = z.object({
  runs: z.array(z.object({
    id: z.uuid(),
    artifactId: z.uuid().nullable(),
    status: z.enum(['pending', 'running', 'awaiting_review', 'succeeded', 'failed', 'unknown', 'cancelled']),
    createdAt: z.iso.datetime(),
    lastAttemptAt: z.iso.datetime().nullable(),
    model: z.string().nullable(),
    promptVersion: z.string().nullable(),
    failureCode: z.string().nullable(),
  })),
})
export type EvaluationHistoryDto = z.infer<typeof evaluationHistoryDtoSchema>

export const evaluationFindingEntrySchema = z.object({
  regionId: z.string(),
  page: z.number().int(),
  id: z.string(),
  kind: z.enum(['no_issue', 'issue', 'unreadable']),
  evidence: z.string(),
  rect: evaluationRectSchema.optional(),
  reportedRect: evaluationRectSchema.optional(),
  range: z.tuple([z.number().int(), z.number().int()]).optional(),
  issue: z.enum(['omission', 'substitution', 'insertion', 'annotation', 'layout']).optional(),
  candidates: z.array(z.string()).optional(),
})
export type EvaluationFindingEntry = z.infer<typeof evaluationFindingEntrySchema>

export const evaluationReviewDtoSchema = z.object({
  id: z.uuid(),
  regionId: z.string(),
  findingId: z.string(),
  judgment: z.enum(['confirmed', 'held', 'dismissed']),
  evidence: z.string(),
  createdAt: z.string(),
  isOwn: z.boolean(),
})
export type EvaluationReviewDto = z.infer<typeof evaluationReviewDtoSchema>

export const recordEvaluationReviewRequestSchema = z.strictObject({
  regionId: z.string().min(1),
  findingId: z.string().min(1),
  judgment: z.enum(['confirmed', 'held', 'dismissed']),
  evidence: z.string().trim().min(1).max(2000),
})
export type RecordEvaluationReviewRequest = z.infer<typeof recordEvaluationReviewRequestSchema>

export const evaluationArtifactDetailDtoSchema = z.object({
  artifact: z.object({
    id: z.uuid(),
    runId: z.uuid().nullable(),
    sourceId: z.number().int(),
    outputVersion: z.number().int(),
    seq: z.number().int(),
    kind: z.string(),
    createdAt: z.string(),
  }),
  lineage: z.object({
    sourceId: z.number().int(),
    inputVersion: z.number().int(),
    outputVersion: z.number().int(),
    originalFileId: z.uuid(),
    originalSha256: z.string(),
    ocrRunId: z.uuid(),
    rawArtifactId: z.uuid(),
    altoArtifactId: z.uuid(),
    budgetId: z.uuid(),
  }),
  manifest: publicEvaluationManifestSchema,
  coordinateBasis: z.string(),
  coverage: z.object({
    targeted: z.number().int(),
    evaluated: z.number().int(),
    unreadable: z.number().int(),
    notRun: z.number().int(),
    invalid: z.number().int(),
  }),
  regions: z.array(z.object({
    regionId: z.string(),
    state: z.string(),
    partialIssue: z.boolean(),
    findings: z.array(z.object({
      id: z.string(),
      kind: z.string(),
      evidence: z.string(),
      rect: evaluationRectSchema.optional(),
      reportedRect: evaluationRectSchema.optional(),
      range: z.tuple([z.number().int(), z.number().int()]).optional(),
      issue: z.string().optional(),
      candidates: z.array(z.string()).optional(),
    })),
  })),
  findings: z.array(evaluationFindingEntrySchema),
  unreadableFindings: z.array(evaluationFindingEntrySchema),
  partialIssues: z.array(z.object({
    regionId: z.string(),
    findings: z.array(evaluationFindingEntrySchema),
  })),
  reviews: z.array(evaluationReviewDtoSchema),
})
export type EvaluationArtifactDetailDto = z.infer<typeof evaluationArtifactDetailDtoSchema>

// ---- Phase C2 外部送信安全基盤（C1の ?preview=true・mock開始APIとは分離した専用契約） ----
// sourceId はRESTパスのみから取り、本文・画像・digest・価格・予算枠のクライアント指定は strict で拒否する。

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/)
const epochMsSchema = z.number().int().positive()

export const createEvaluationPreviewRequestSchema = z.strictObject({
  inputVersion: z.number().int().positive(),
  ocrRunId: z.uuid(),
  altoArtifactId: z.uuid().optional(),
  profileKey: z.string().min(1).max(120),
  purpose: z.literal('ocr_evaluate'),
  targets: z.array(evaluationTargetRequestSchema).min(1).max(50),
  display: z.enum(['markers', 'outline']).default('markers'),
  paddingX: z.number().int().min(0).max(200).default(24),
  paddingY: z.number().int().min(0).max(200).default(12),
})
export type CreateEvaluationPreviewRequest = z.infer<typeof createEvaluationPreviewRequestSchema>

// 研究者に見せるPreview表示用DTO。画像Base64・権利Evidence・内部メタデータ・secretRefは含めない。
export const evaluationPreviewDisplaySchema = z.object({
  sourceId: z.number().int(),
  inputVersion: z.number().int(),
  ocrRunId: z.uuid(),
  altoArtifactId: z.uuid(),
  regions: z.array(z.object({
    id: z.string(),
    page: z.number().int(),
    rect: evaluationRectSchema,
    text: z.string(),
  })),
  gatewayId: z.string().nullable(),
  finalProviderId: z.string(),
  modelId: z.string(),
  purpose: z.string(),
  priceRevision: z.string(),
  estimatedCostCents: z.number().int(),
  maxRequestCents: z.number().int(),
  rightsRevisionCount: z.number().int(),
  profileRevisionNo: z.number().int(),
  policyVersion: z.string(),
})
export type EvaluationPreviewDisplayDto = z.infer<typeof evaluationPreviewDisplaySchema>

export const evaluationPreviewIssuedDtoSchema = z.object({
  previewId: z.uuid(),
  previewDigest: sha256HexSchema,
  expiresAt: z.iso.datetime(),
  display: evaluationPreviewDisplaySchema,
})
export type EvaluationPreviewIssuedDto = z.infer<typeof evaluationPreviewIssuedDtoSchema>

export const evaluationPreviewStatusDtoSchema = evaluationPreviewIssuedDtoSchema.extend({
  consumed: z.boolean(),
  consumedRunId: z.uuid().nullable(),
})
export type EvaluationPreviewStatusDto = z.infer<typeof evaluationPreviewStatusDtoSchema>

export const confirmEvaluationPreviewRequestSchema = z.strictObject({
  previewDigest: sha256HexSchema,
  consentAccepted: z.literal(true),
})
export type ConfirmEvaluationPreviewRequest = z.infer<typeof confirmEvaluationPreviewRequestSchema>

export const confirmEvaluationPreviewResponseSchema = z.object({
  runId: z.uuid(),
})
export type ConfirmEvaluationPreviewResponse = z.infer<typeof confirmEvaluationPreviewResponseSchema>

// Rights Registry（owner限定の登録・認可済み閲覧）
export const rightsConditionSchema = z.strictObject({
  type: z.enum(['zero-data-retention', 'no-model-training', 'research-purpose-only', 'manual-review-confirmed']),
})
const stringListSchema = z.array(z.string().min(1).max(120)).min(1).max(50)
export const rightsRuleSchema = z.strictObject({
  effect: z.enum(['permit', 'prohibit', 'unknown']),
  action: z.literal('external-ai-transfer'),
  purposes: stringListSchema.optional(),
  providerIds: stringListSchema.optional(),
  gatewayIds: stringListSchema.optional(),
  models: stringListSchema.optional(),
  regions: stringListSchema.optional(),
  retentionPolicies: z.array(z.enum(['zero-retention', 'limited-retention', 'unknown'])).min(1).max(5).optional(),
  trainingPolicies: z.array(z.enum(['not-used', 'used', 'unknown'])).min(1).max(5).optional(),
  validUntilMs: epochMsSchema.optional(),
  reviewDueAtMs: epochMsSchema.optional(),
  evidenceIds: z.array(z.string().min(1).max(80)).min(1).max(50),
  constraints: z.array(rightsConditionSchema).max(10).optional(),
})
export type RightsRule = z.infer<typeof rightsRuleSchema>

export const rightsEvidenceSchema = z.strictObject({
  id: z.string().min(1).max(80),
  basisType: z.string().min(1).max(80),
  uri: z.string().regex(/^https:\/\/\S+$/).max(2000),
  verifiedBy: z.string().min(1).max(120),
  verifiedAtMs: epochMsSchema,
  reviewDueAtMs: epochMsSchema.optional(),
  evidenceArtifactId: z.uuid().optional(),
})
export type RightsEvidence = z.infer<typeof rightsEvidenceSchema>

export const createRightsRevisionRequestSchema = z.strictObject({
  sourceId: z.number().int().positive(),
  artifactId: z.uuid().optional(),
  rules: z.array(rightsRuleSchema).min(1).max(100),
  evidence: z.array(rightsEvidenceSchema).min(1).max(50),
})
export type CreateRightsRevisionRequest = z.infer<typeof createRightsRevisionRequestSchema>

export const rightsRevisionDtoSchema = z.object({
  id: z.uuid(),
  sourceId: z.number().int(),
  artifactId: z.uuid().nullable(),
  revisionNo: z.number().int(),
  contentSha256: sha256HexSchema,
  rules: z.array(rightsRuleSchema),
  evidence: z.array(rightsEvidenceSchema),
  createdAt: z.string(),
})
export type RightsRevisionDto = z.infer<typeof rightsRevisionDtoSchema>
export const listRightsRevisionsDtoSchema = z.object({ revisions: z.array(rightsRevisionDtoSchema) })

// Provider Profile Revision（owner限定の登録・認可済み閲覧。secretRefは環境変数名の参照のみでキー値を保存しない）
const retentionValueSchema = z.enum(['zero', 'none', 'limited', 'unknown'])
export const providerProfileBodySchema = z.strictObject({
  profileKey: z.string().min(1).max(120),
  route: z.enum(['gateway', 'direct']),
  gateway: z.strictObject({
    id: z.string().min(1).max(80),
    operator: z.string().max(200).optional(),
    origin: z.string().regex(/^https:\/\/\S+$/),
    verified: z.boolean(),
    reviewDueAtMs: epochMsSchema,
    retention: z.strictObject({ inference: retentionValueSchema, monitoring: retentionValueSchema, abuse: retentionValueSchema, cacheFiles: retentionValueSchema }),
    trainingPolicy: z.enum(['not-used', 'used', 'unknown']),
    zdrSupported: z.boolean(),
    zdrEnabled: z.boolean(),
    processingRegions: z.array(z.string().min(1).max(40)).max(20),
    evidenceUrls: z.array(z.string().regex(/^https:\/\/\S+$/)).min(1).max(20),
    verifiedBy: z.string().min(1).max(120),
    verifiedAtMs: epochMsSchema,
  }).nullable().optional(),
  finalProvider: z.strictObject({
    id: z.string().min(1).max(80),
    organization: z.string().max(200).optional(),
    origin: z.string().regex(/^https:\/\/\S+$/),
    verified: z.boolean(),
    reviewDueAtMs: epochMsSchema,
    retention: z.strictObject({ inference: retentionValueSchema, monitoring: retentionValueSchema, abuse: retentionValueSchema, cacheFiles: retentionValueSchema }),
    trainingPolicy: z.enum(['not-used', 'used', 'unknown']),
    zdrSupported: z.boolean(),
    zdrEnabled: z.boolean(),
    processingRegions: z.array(z.string().min(1).max(40)).max(20),
    evidenceUrls: z.array(z.string().regex(/^https:\/\/\S+$/)).min(1).max(20),
    verifiedBy: z.string().min(1).max(120),
    verifiedAtMs: epochMsSchema,
  }),
  endpointOrigin: z.string().regex(/^https:\/\/\S+$/),
  apiType: z.literal('openai-chat-completions'),
  modelId: z.string().min(1).max(120),
  expectedModelVersion: z.string().max(120).optional(),
  allowedPurposes: z.array(z.literal('ocr_evaluate')).min(1).max(5),
  allowedDataClassifications: z.array(z.enum(['normal', 'highly-confidential'])).min(1).max(5),
  unverifiedFields: z.array(z.string().max(120)).max(50),
  reviewDueAtMs: epochMsSchema,
  evidenceRefs: z.array(z.strictObject({
    id: z.string().min(1).max(80),
    uri: z.string().regex(/^https:\/\/\S+$/),
  })).min(1).max(20),
  secretRef: z.string().regex(/^env:[A-Z][A-Z0-9_]*$/).optional(),
})
export type ProviderProfileBody = z.infer<typeof providerProfileBodySchema>

export const createProviderProfileRevisionRequestSchema = z.strictObject({
  body: providerProfileBodySchema,
})
export type CreateProviderProfileRevisionRequest = z.infer<typeof createProviderProfileRevisionRequestSchema>

export const providerProfilePublicDtoSchema = z.object({
  profileKey: z.string(),
  revisionNo: z.number().int(),
  contentSha256: sha256HexSchema,
  route: z.enum(['gateway', 'direct']),
  gatewayId: z.string().nullable(),
  finalProviderId: z.string(),
  modelId: z.string(),
  reviewDueAtMs: epochMsSchema,
})
export type ProviderProfilePublicDto = z.infer<typeof providerProfilePublicDtoSchema>
export const listProviderProfilesDtoSchema = z.object({ profiles: z.array(providerProfilePublicDtoSchema) })
