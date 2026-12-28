import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { CreateEvaluationPreviewRequest } from '@siso-den/shared'
import { createOpenAICompatibleAdapter } from '../evaluation/providers/openai-compatible.ts'
import { buildEvaluationInput, type QueryExecutor } from '../evaluation/input.ts'
import { verifyFixedInputHashes } from '../evaluation/input.ts'
import { toPublicManifest, type InputManifest, type PublicManifest } from '../evaluation/manifest.ts'
import { canonicalDigest, sha256Hex } from './canon.ts'
import { C2_PROMPT_TEXT, C2_PROMPT_VERSION } from './constants.ts'
import { buildH4OcrEvalDto, type H4OcrEvalDto } from './pdp.ts'
import type { ProviderProfileBody } from '@siso-den/shared'
import type { Queryable } from './tx.ts'

export const C2_ENDPOINT_PATH = '/inference/openai/v1/chat/completions'
export const C2_BASE_URL_PATH = '/inference/openai/v1'

// pg のトランザクションクライアントを既存 buildEvaluationInput / verifyFixedInputHashes が要求する QueryExecutor へ接続する
export function pgQueryExecutor(tx: Queryable): QueryExecutor {
  const dialect = new PgDialect()
  return {
    async execute(query: SQL) {
      const compiled = dialect.sqlToQuery(query)
      return tx.query(compiled.sql, compiled.params)
    },
  }
}

// 既存の共通 OpenAI 互換 Adapter（buildRequestBody）を再利用して実HTTP body文字列を固定する
export function buildRequestBodyWithAdapter(dto: H4OcrEvalDto, profileBody: ProviderProfileBody): string {
  const settings = {
    kind: 'moonshot' as const,
    modelId: profileBody.modelId,
    maxOutputTokens: 1024,
    jsonObjectMode: false,
    baseUrl: `${profileBody.endpointOrigin}${C2_BASE_URL_PATH}`,
    timeoutMs: 30_000,
    useOpenCode: true,
    useOpenCodeTokenHelper: false,
    openCodeHelperPath: '',
  }
  const adapter = createOpenAICompatibleAdapter('moonshot', settings)
  return adapter.buildRequestBody({
    images: dto.regions.map(r => ({ base64: r.imageBase64, mimeType: 'image/png' })),
    ocrText: JSON.stringify({ regionList: dto.regions.map(r => ({ regionId: r.id, page: r.page, rect: r.rect, ocr: r.text })) }),
    prompt: C2_PROMPT_TEXT,
  })
}

export type C2FixedInputParams = {
  sourceId: number
  inputVersion: number
  ocrRunId: string
  altoArtifactId?: string
  targets: CreateEvaluationPreviewRequest['targets']
  display: CreateEvaluationPreviewRequest['display']
  paddingX: number
  paddingY: number
  budgetId: string
}

export type BuiltC2FixedInput = {
  manifest: InputManifest
  publicManifest: PublicManifest
  dto: H4OcrEvalDto
  payloadDigest: string
  requestBody: string
  requestBodySha256: string
  manifestPayloadHash: string
  rawBodySha256: string
  altoBodySha256: string
  originalSha256: string
  originalFileId: string
  rawArtifactId: string
  altoArtifactId: string
}

// Preview発行時（トランザクション外）にサーバー側DB・原典・ALTOから切り抜きを生成し、H4 DTOと実HTTP bodyを固定する。
// クライアントからの画像Base64・OCR本文は一切使わない（既存 buildEvaluationInput を再利用）。
export async function buildC2FixedInput(
  executor: QueryExecutor,
  params: C2FixedInputParams,
  options: { storageRoot: string },
  profileBody: ProviderProfileBody,
): Promise<BuiltC2FixedInput> {
  const manifest = await buildEvaluationInput(executor, {
    sourceId: params.sourceId,
    inputVersion: params.inputVersion,
    ocrRunId: params.ocrRunId,
    altoArtifactId: params.altoArtifactId,
    budgetId: params.budgetId,
    display: params.display,
    paddingX: params.paddingX,
    paddingY: params.paddingY,
    targets: params.targets,
  }, { storageRoot: options.storageRoot })

  const dto = buildH4OcrEvalDto({
    approvedPromptVersion: C2_PROMPT_VERSION,
    regions: manifest.regions.map(r => ({ id: r.id, page: r.page, rect: r.rect, text: r.text, imageBase64: r.imageBase64 })),
  })
  const payloadDigest = canonicalDigest(dto)
  const requestBody = buildRequestBodyWithAdapter(dto, profileBody)
  return {
    manifest,
    publicManifest: toPublicManifest(manifest),
    dto,
    payloadDigest,
    requestBody,
    requestBodySha256: sha256Hex(requestBody),
    manifestPayloadHash: manifest.payloadHash,
    rawBodySha256: manifest.rawBodySha256,
    altoBodySha256: manifest.altoBodySha256,
    originalSha256: manifest.originalSha256,
    originalFileId: manifest.originalFileId,
    rawArtifactId: manifest.rawArtifactId,
    altoArtifactId: manifest.altoArtifactId,
  }
}

// Confirm内（短いDB Tx）での再照合：DBの原典・raw/ALTOハッシュ、H4 DTO digest、実HTTP body SHA-256を再計算して照合する。
// 巨大な画像Base64を含む requestBody 文字列は送信直前計算であり公開しない。
export async function verifyC2FixedInputInDb(
  tx: Queryable,
  imm: {
    sourceId: number; inputVersion: number; ocrRunId: string; originalFileId: string; originalSha256: string
    rawArtifactId: string; rawBodySha256: string; altoArtifactId: string; altoBodySha256: string
    h4Dto: H4OcrEvalDto; payloadDigest: string; requestBodySha256: string
  },
  profileBody: ProviderProfileBody,
): Promise<boolean> {
  const executor = pgQueryExecutor(tx)
  const manifestShape = {
    ocrRunId: imm.ocrRunId,
    sourceId: imm.sourceId,
    inputVersion: imm.inputVersion,
    originalFileId: imm.originalFileId,
    rawArtifactId: imm.rawArtifactId,
    altoArtifactId: imm.altoArtifactId,
    originalSha256: imm.originalSha256,
    rawBodySha256: imm.rawBodySha256,
    altoBodySha256: imm.altoBodySha256,
  } as unknown as InputManifest
  if (!(await verifyFixedInputHashes(executor, manifestShape))) return false
  if (canonicalDigest(imm.h4Dto) !== imm.payloadDigest) return false
  const rebuiltBody = buildRequestBodyWithAdapter(imm.h4Dto, profileBody)
  return sha256Hex(rebuiltBody) === imm.requestBodySha256
}

export { sql }
