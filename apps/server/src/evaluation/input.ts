import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { originalPath } from '../storage/originals.ts'
import { getOcrConfig } from '../ocr/config.ts'
import { hashFileSha256 } from '../ocr/engine.ts'
import { runOcrSubprocess } from '../ocr/subprocess.ts'
import {
  EVALUATION_PROMPT_VERSION, finalizePayloadHash, rectSchema, sha256Hex, type InputManifest, type ManifestPage, type Rect,
} from './manifest.ts'

export class EvaluationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'EvaluationError'
  }
}

export const targetInputSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional(),
  page: z.number().int().positive(),
  lineId: z.string().min(1).optional(),
  rect: rectSchema.optional(),
}).refine(value => (value.lineId === undefined) !== (value.rect === undefined), {
  message: 'lineId または rect のどちらか一方を指定してください',
})

export const buildInputRequestSchema = z.strictObject({
  sourceId: z.number().int().positive(),
  inputVersion: z.number().int().positive(),
  originalFileId: z.uuid().optional(),
  ocrRunId: z.uuid(),
  altoArtifactId: z.uuid().optional(),
  budgetId: z.uuid(),
  display: z.enum(['markers', 'outline']).default('markers'),
  paddingX: z.number().int().min(0).max(200).default(24),
  paddingY: z.number().int().min(0).max(200).default(12),
  targets: z.array(targetInputSchema).min(1).max(50),
})
export type BuildInputRequest = z.input<typeof buildInputRequestSchema>

export type QueryExecutor = { execute: (query: ReturnType<typeof sql>) => Promise<unknown> }

type RowsResult<T> = { rows: T[] }

async function rowsOf<T>(executor: QueryExecutor, query: ReturnType<typeof sql>): Promise<T[]> {
  const result = (await executor.execute(query)) as RowsResult<T>
  return result.rows
}

const pythonOutputSchema = z.object({
  coordinateBasis: z.literal('rendered_page_pixels'),
  display: z.enum(['markers', 'outline']),
  pages: z.array(z.object({
    page: z.number(), width: z.number(), height: z.number(),
    pageSizePoints: z.tuple([z.number(), z.number()]), rotation: z.number(),
    renderScale: z.number(), effectiveDpi: z.number(),
  })).min(1),
  regions: z.array(z.object({
    id: z.string(), page: z.number(), lineId: z.string().optional(),
    altoBox: z.array(z.number()).optional(), rect: z.array(z.number()),
    text: z.string(), textSha256: z.string(), imageFile: z.string(), imageSha256: z.string(),
    imageWidth: z.number(), imageHeight: z.number(), cropOrigin: z.array(z.number()),
    cropSize: z.array(z.number()), gutter: z.number(), pageFromImageOffset: z.array(z.number()),
    cropTargetRect: z.array(z.number()),
  })).min(1),
})

// 認可済み原典・OCR Run・ALTOをDBとストレージで照合し、サーバー側で切り抜きを生成して固定Manifestを作る。
// クライアントからの画像・OCR文字列は一切受け付けない。
export async function buildEvaluationInput(
  executor: QueryExecutor,
  request: BuildInputRequest,
  options: { storageRoot: string; config?: ReturnType<typeof getOcrConfig>; signal?: AbortSignal },
): Promise<InputManifest> {
  const input = buildInputRequestSchema.parse(request)
  const targets = input.targets.map((target, index) => ({ ...target, id: target.id ?? `r${index + 1}` }))
  if (new Set(targets.map(target => target.id)).size !== targets.length) {
    throw new EvaluationError(400, 'DUPLICATE_TARGET', '評価対象IDが重複しています')
  }

  const [run] = await rowsOf<{
    id: string; kind: string; status: string; source_id: number; input_version: number; original_file_id: string | null
  }>(executor, sql`
    select id, kind, status, source_id, input_version, original_file_id from siso.runs
    where id = ${input.ocrRunId}
  `)
  if (!run || run.source_id !== input.sourceId || run.input_version !== input.inputVersion || run.kind !== 'ocr') {
    throw new EvaluationError(404, 'OCR_RUN_NOT_FOUND', '指定したOCR Runが対象史料・版に存在しません')
  }
  if (run.status !== 'succeeded' || !run.original_file_id) {
    throw new EvaluationError(400, 'OCR_RUN_NOT_SUCCEEDED', '完了済みのOCR Runのみ評価できます')
  }
  if (input.originalFileId && input.originalFileId !== run.original_file_id) {
    throw new EvaluationError(400, 'INVALID_ORIGINAL', '指定原典がOCR Runの原典と一致しません')
  }

  const [original] = await rowsOf<{
    id: string; size: string | number; sha256: string; mime_type: string; filename: string
  }>(executor, sql`
    select id, size, sha256, mime_type, filename from siso.original_files
    where id = ${run.original_file_id} and source_id = ${input.sourceId} and version = ${input.inputVersion}
  `)
  // 既存OCR受付（runs.post.ts）と同じPDF判定: MIMEに加えて .pdf ファイル名もPDFとみなす
  const isPdf = Boolean(original) && (original.mime_type === 'application/pdf' || original.filename.toLowerCase().endsWith('.pdf'))
  const isImage = Boolean(original) && !isPdf && original.mime_type.startsWith('image/')
  if (!original || (!isPdf && !isImage)) {
    throw new EvaluationError(400, 'INVALID_ORIGINAL', '対象版の原典を確認できません')
  }

  const artifacts = await rowsOf<{ id: string; kind: string; body: Record<string, unknown>; body_text: string }>(
    executor,
    sql`
      select id, kind, body, body::text as body_text from siso.artifacts
      where run_id = ${run.id} and source_id = ${input.sourceId} and output_version = ${input.inputVersion}
        and kind in ('ocr_raw', 'ocr_alto') order by seq
    `,
  )
  const raws = artifacts.filter(item => item.kind === 'ocr_raw')
  const altos = artifacts.filter(item => item.kind === 'ocr_alto')
  if (raws.length !== 1 || altos.length !== 1) {
    throw new EvaluationError(400, 'INVALID_OCR_ARTIFACTS', 'ocr_raw と ocr_alto が一意に特定できません')
  }
  const raw = raws[0]
  const alto = altos[0]
  if (input.altoArtifactId && alto.id !== input.altoArtifactId) {
    throw new EvaluationError(400, 'INVALID_OCR_ARTIFACTS', '選択したALTOがOCR Runと一致しません')
  }
  if (raw.body.inputOriginalFileId !== original.id || alto.body.inputOriginalFileId !== original.id ||
      raw.body.inputSha256 !== original.sha256 || alto.body.inputSha256 !== original.sha256) {
    throw new EvaluationError(400, 'INVALID_ORIGINAL', 'OCR成果が参照する原典・ハッシュが一致しません')
  }

  const rawPages = Array.isArray(raw.body.pages) ? raw.body.pages as Record<string, unknown>[] : []
  const altoPages = Array.isArray(alto.body.pages) ? alto.body.pages as Record<string, unknown>[] : []
  const pageNumbers = [...new Set(targets.map(target => target.page))]
  const pageEntries = pageNumbers.map(pageNumber => {
    const altoPage = altoPages.find(item => item.page === pageNumber)
    const rawPage = rawPages.find(item => item.page === pageNumber)
    if (!altoPage || !rawPage || typeof altoPage.xml !== 'string' || typeof rawPage.xml !== 'string' ||
        typeof altoPage.width !== 'number' || typeof altoPage.height !== 'number' ||
        typeof altoPage.renderScale !== 'number' || !Number.isFinite(altoPage.renderScale)) {
      throw new EvaluationError(400, 'INVALID_PAGE', '対象ページのOCR成果または寸法情報がありません')
    }
    if (sha256Hex(altoPage.xml) !== altoPage.sha256 || sha256Hex(rawPage.xml) !== rawPage.sha256) {
      throw new EvaluationError(400, 'OCR_XML_HASH_MISMATCH', 'OCR XMLのハッシュが一致しません')
    }
    return {
      page: pageNumber,
      width: altoPage.width,
      height: altoPage.height,
      renderScale: altoPage.renderScale,
      vertical: Boolean(altoPage.vertical),
      rawXml: rawPage.xml,
      rawSha256: String(rawPage.sha256),
      altoXml: altoPage.xml,
      altoSha256: String(altoPage.sha256),
    }
  })

  const [budget] = await rowsOf<{ id: string }>(executor, sql`select id from siso.budgets where id = ${input.budgetId}`)
  if (!budget) throw new EvaluationError(400, 'INVALID_BUDGET', '指定した予算が存在しません')

  const filePath = originalPath(options.storageRoot, original.id)
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size !== Number(original.size) || (await hashFileSha256(filePath)) !== original.sha256) {
      throw new Error('original mismatch')
    }
  } catch {
    throw new EvaluationError(503, 'ORIGINAL_UNAVAILABLE', '原典ファイルの整合性を確認できませんでした')
  }

  const config = options.config ?? getOcrConfig()
  const workDir = await mkdtemp(join(tmpdir(), 'siso-eval-input-'))
  try {
    const outDir = join(workDir, 'out')
    const requestPath = join(workDir, 'request.json')
    await writeFile(requestPath, JSON.stringify({
      originalPath: filePath,
      expectedOriginalSha256: original.sha256,
      mimeType: isPdf ? 'application/pdf' : original.mime_type,
      // 判定済みのPDF/画像の別をPythonにも渡す
      altoXsd: config.altoXsd,
      xlinkXsd: config.xlinkXsd,
      outDir,
      display: input.display,
      paddingX: input.paddingX,
      paddingY: input.paddingY,
      pages: pageEntries,
      targets,
    }), 'utf8')

    const subprocess = await runOcrSubprocess(
      config.python,
      [join(config.repoRoot, 'lib', 'ocr_evaluate_input.py'), '--request', requestPath],
      { cwd: workDir, signal: options.signal, timeoutMs: 120_000, graceMs: config.graceMs, maxOutputBytes: 8 * 1024 * 1024 },
    )
    if (subprocess.status !== 'succeeded') {
      throw new EvaluationError(400, 'INVALID_EVALUATION_INPUT', '原典・ALTOから評価領域を構成できませんでした')
    }
    const parsed = pythonOutputSchema.parse(JSON.parse(subprocess.stdout.trim()))
    const regions = []
    for (const region of parsed.regions) {
      const { imageFile, ...withoutFile } = region
      const png = await readFile(join(outDir, imageFile))
      if (sha256Hex(png) !== region.imageSha256) {
        throw new EvaluationError(500, 'CROP_HASH_MISMATCH', '生成した切り抜き画像のハッシュが一致しません')
      }
      regions.push({
        ...withoutFile,
        altoBox: region.altoBox as Rect | undefined,
        rect: region.rect as Rect,
        cropOrigin: region.cropOrigin as [number, number],
        cropSize: region.cropSize as [number, number],
        pageFromImageOffset: region.pageFromImageOffset as [number, number],
        cropTargetRect: region.cropTargetRect as Rect,
        imageBase64: png.toString('base64'),
      })
    }
    return finalizePayloadHash({
      manifestVersion: 1,
      promptVersion: EVALUATION_PROMPT_VERSION,
      sourceId: input.sourceId,
      inputVersion: input.inputVersion,
      originalFileId: original.id,
      originalSha256: original.sha256,
      ocrRunId: run.id,
      rawArtifactId: raw.id,
      rawBodySha256: sha256Hex(raw.body_text),
      altoArtifactId: alto.id,
      altoBodySha256: sha256Hex(alto.body_text),
      budgetId: input.budgetId,
      display: input.display,
      paddingX: input.paddingX,
      paddingY: input.paddingY,
      coordinateBasis: 'rendered_page_pixels',
      pages: parsed.pages as ManifestPage[],
      regions,
    })
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {})
  }
}

// Worker実行時の入力不変性確認（DB上の原典ハッシュ・OCR Artifact本文・領域ペイロードを照合）
export async function verifyFixedInputHashes(executor: QueryExecutor, manifest: InputManifest): Promise<boolean> {
  const rows = await rowsOf<{ original_hash: string; raw_text: string; alto_text: string }>(executor, sql`
    select o.sha256 original_hash, raw.body::text raw_text, alto.body::text alto_text
    from siso.runs r
    join siso.original_files o on (o.id, o.source_id, o.version) = (r.original_file_id, r.source_id, r.input_version)
    join siso.artifacts raw on (raw.run_id, raw.source_id, raw.output_version) = (r.id, r.source_id, r.input_version)
    join siso.artifacts alto on (alto.run_id, alto.source_id, alto.output_version) = (r.id, r.source_id, r.input_version)
    where (r.id, r.source_id, r.input_version, o.id, raw.id, alto.id) = (
      ${manifest.ocrRunId}, ${manifest.sourceId}, ${manifest.inputVersion},
      ${manifest.originalFileId}, ${manifest.rawArtifactId}, ${manifest.altoArtifactId}
    )
      and r.kind = 'ocr' and r.status = 'succeeded' and raw.kind = 'ocr_raw' and alto.kind = 'ocr_alto'
      and raw.body->>'inputOriginalFileId' = o.id::text and alto.body->>'inputOriginalFileId' = o.id::text
      and raw.body->>'inputSha256' = o.sha256 and alto.body->>'inputSha256' = o.sha256
    for share of r
  `)
  const match = rows[0]
  if (!match || rows.length !== 1) return false
  return match.original_hash === manifest.originalSha256
    && sha256Hex(match.raw_text) === manifest.rawBodySha256
    && sha256Hex(match.alto_text) === manifest.altoBodySha256
}
