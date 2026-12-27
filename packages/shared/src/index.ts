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
