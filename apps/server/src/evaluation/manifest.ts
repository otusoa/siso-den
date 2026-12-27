import { createHash } from 'node:crypto'
import { z } from 'zod'

export const EVALUATION_PROMPT_VERSION = 'qa07-product-mock-v1'

export const rectSchema = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().positive(),
  z.number().int().positive(),
])
export type Rect = z.infer<typeof rectSchema>

export const manifestRegionSchema = z.strictObject({
  id: z.string().min(1),
  page: z.number().int().positive(),
  lineId: z.string().min(1).optional(),
  altoBox: rectSchema.optional(),
  rect: rectSchema,
  text: z.string(),
  textSha256: z.string().length(64),
  imageBase64: z.base64(),
  imageSha256: z.string().length(64),
  imageWidth: z.number().int().positive(),
  imageHeight: z.number().int().positive(),
  cropOrigin: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
  cropSize: z.tuple([z.number().int().positive(), z.number().int().positive()]),
  gutter: z.number().int().nonnegative(),
  pageFromImageOffset: z.tuple([z.number().int(), z.number().int()]),
  cropTargetRect: rectSchema,
})
export type ManifestRegion = z.infer<typeof manifestRegionSchema>

export const manifestPageSchema = z.strictObject({
  page: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  pageSizePoints: z.tuple([z.number().positive(), z.number().positive()]),
  rotation: z.number().int(),
  renderScale: z.number().positive(),
  effectiveDpi: z.number().positive(),
})
export type ManifestPage = z.infer<typeof manifestPageSchema>

// サーバー内部でのみ保持する固定入力Manifest（runs.result に保存し、APIでは imageBase64 を外して返す）
export const inputManifestSchema = z.strictObject({
  manifestVersion: z.literal(1),
  promptVersion: z.literal(EVALUATION_PROMPT_VERSION),
  sourceId: z.number().int().positive(),
  inputVersion: z.number().int().positive(),
  originalFileId: z.uuid(),
  originalSha256: z.string().length(64),
  ocrRunId: z.uuid(),
  rawArtifactId: z.uuid(),
  rawBodySha256: z.string().length(64),
  altoArtifactId: z.uuid(),
  altoBodySha256: z.string().length(64),
  budgetId: z.uuid(),
  display: z.enum(['markers', 'outline']),
  paddingX: z.number().int().nonnegative(),
  paddingY: z.number().int().nonnegative(),
  coordinateBasis: z.literal('rendered_page_pixels'),
  pages: z.array(manifestPageSchema).min(1),
  regions: z.array(manifestRegionSchema).min(1),
  payloadHash: z.string().length(64),
})
export type InputManifest = z.infer<typeof inputManifestSchema>

const publicRegionSchema = manifestRegionSchema.omit({ imageBase64: true })
const publicManifestObject = inputManifestSchema.omit({ regions: true }).extend({
  regions: z.array(publicRegionSchema).min(1),
})
export const publicManifestSchema = publicManifestObject
export type PublicManifest = z.infer<typeof publicManifestSchema>

export const sha256Hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

// 実際にモックProviderへ渡すペイロード（対象領域の画像とOCR文字列のみ・AI-Hの最小送信範囲）
export function payloadFor(manifest: Pick<InputManifest, 'display' | 'regions'>): string {
  return JSON.stringify({
    purpose: 'ocr_evaluate',
    promptVersion: EVALUATION_PROMPT_VERSION,
    display: manifest.display,
    regions: manifest.regions.map(region => ({
      id: region.id,
      page: region.page,
      rect: region.rect,
      text: region.text,
      imageBase64: region.imageBase64,
      imageSha256: region.imageSha256,
      pageFromImageOffset: region.pageFromImageOffset,
      cropTargetRect: region.cropTargetRect,
    })),
  })
}

export function finalizePayloadHash(manifest: Omit<InputManifest, 'payloadHash'>): InputManifest {
  // 実際にProviderへ渡す正規化済みペイロード全体（purpose・promptVersion・表示方式・画像・文字列・座標）を固定する
  return inputManifestSchema.parse({ ...manifest, payloadHash: sha256Hex(payloadFor(manifest)) })
}

export function toPublicManifest(manifest: InputManifest): PublicManifest {
  return publicManifestSchema.parse({
    ...manifest,
    regions: manifest.regions.map(({ imageBase64: _image, ...rest }) => rest),
  })
}

// 固定Manifestの各種ハッシュが改変されていないかを検証する
export function verifyManifestIntegrity(manifest: InputManifest): boolean {
  const { payloadHash: _payload, ...rest } = manifest
  if (finalizePayloadHash(rest).payloadHash !== manifest.payloadHash) return false
  return manifest.regions.every(region =>
    sha256Hex(Buffer.from(region.imageBase64, 'base64')) === region.imageSha256
    && sha256Hex(region.text) === region.textSha256)
}
