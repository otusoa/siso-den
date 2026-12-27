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
