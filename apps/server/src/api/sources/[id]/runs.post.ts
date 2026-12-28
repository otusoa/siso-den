import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { apiErrorSchema, createOcrRunRequestSchema, type RunDto } from '@siso-den/shared'
import { canRequestOcr, getAuth, mayRead } from '../../../auth/auth'
import { revisionNumber } from '../../../auth/source-reader'
import { getDatabase } from '../../../db/connection'
import { originalFiles, runs, sourceRevisions, sources } from '../../../db/schema'
import { getOcrConfig } from '../../../ocr/config.ts'
import { pdfPageCount } from '../../../ocr/engine.ts'
import { originalPath } from '../../../storage/originals'
import { jsonResponse, toRunDto } from '../../../runs/dto'

// 機能4: OCR Run 手動作成 POST /api/sources/:id/runs（詳細設計 §3.4）
const error = (code: string, message: string, status: number) => Response.json(
  apiErrorSchema.parse({ error: { code, message } }), { status, headers: { 'cache-control': 'no-store' } },
)

export default defineHandler(async (event) => {
  const auth = getAuth()
  const db = getDatabase()
  const storageRoot = process.env.SISO_STORAGE_ROOT
  if (!auth || !db || !storageRoot) return error('NOT_CONFIGURED', 'サーバー設定が不足しています', 503)

  const sourceId = revisionNumber(event.context.params?.id)
  if (!sourceId) return error('NOT_FOUND', '対象の史料が見つかりません', 404)

  const session = await auth.api.getSession({ headers: event.req.headers })
  const actor = session && { id: session.user.id, role: session.user.role, stopped: session.user.stopped }
  if (!session || !actor) return error('UNAUTHENTICATED', '認証が必要です', 401)

  let body: unknown
  try {
    body = await event.req.json()
  } catch {
    return error('INVALID_REQUEST', 'リクエスト本体がJSONではありません', 400)
  }
  const parsed = createOcrRunRequestSchema.safeParse(body)
  if (!parsed.success) return error('INVALID_REQUEST', 'リクエストの形式が不正です', 400)
  const request = parsed.data

  const [source] = await db.select().from(sources).where(eq(sources.id, sourceId))
  if (!source || !mayRead(actor, source.visibility)) return error('NOT_FOUND', '対象の史料が見つかりません', 404)
  if (!canRequestOcr(actor, source.visibility)) {
    return error('FORBIDDEN', 'OCR実行には研究者またはオーナー権限が必要です', 403)
  }

  const [revision] = await db.select({ version: sourceRevisions.version }).from(sourceRevisions)
    .where(and(eq(sourceRevisions.sourceId, sourceId), eq(sourceRevisions.version, request.inputVersion)))
  if (!revision) return error('REVISION_NOT_FOUND', '対象の版が見つかりません', 404)

  const [original] = await db.select().from(originalFiles)
    .where(and(
      eq(originalFiles.id, request.originalFileId),
      eq(originalFiles.sourceId, sourceId),
      eq(originalFiles.version, request.inputVersion),
    ))
  if (!original) return error('INVALID_ORIGINAL', '指定原典が対象版の原典ではありません', 400)

  // ページ範囲の検証（原典のページ数の範囲内・画像は1ページのみ）
  const isPdf = original.mimeType === 'application/pdf' || original.filename.toLowerCase().endsWith('.pdf')
  const isImage = original.mimeType.startsWith('image/')
  if (!isPdf && !isImage) return error('UNSUPPORTED_ORIGINAL_TYPE', 'PDFまたは画像の原典のみOCRできます', 422)

  let pageCount = 1
  if (isPdf) {
    try {
      pageCount = await pdfPageCount(originalPath(storageRoot, original.id), getOcrConfig())
    } catch {
      return error('ORIGINAL_PAGE_COUNT_FAILED', 'PDFのページ数を確認できませんでした', 422)
    }
  }
  if (request.pageFrom !== undefined && request.pageTo !== undefined) {
    if (request.pageTo > pageCount) return error('INVALID_PAGE_RANGE', 'ページ範囲が原典の範囲外です', 400)
  }

  const pageFrom = request.pageFrom ?? null
  const pageTo = request.pageTo ?? null
  const progressTotal = isPdf
    ? (pageFrom !== null && pageTo !== null ? pageTo - pageFrom + 1 : pageCount)
    : 1
  // 同一原典・同一入力版・同一ページ範囲の実行条件をサーバー側で直列化するキー
  const lockKey = `ocr-run:${sourceId}:${original.id}:${request.inputVersion}:${pageFrom ?? 'all'}:${pageTo ?? 'all'}`
  const activeConditions = [
    eq(runs.kind, 'ocr'),
    eq(runs.sourceId, sourceId),
    eq(runs.originalFileId, original.id),
    eq(runs.inputVersion, request.inputVersion),
    pageFrom === null ? isNull(runs.pageFrom) : eq(runs.pageFrom, pageFrom),
    pageTo === null ? isNull(runs.pageTo) : eq(runs.pageTo, pageTo),
    inArray(runs.status, ['pending', 'running']),
  ]

  let outcome: { run: typeof runs.$inferSelect, deduplicated: boolean }
  try {
    // Run 作成と Job 登録（SECURITY DEFINER 関数経由）を同一トランザクションで実行（INT-T03実績）
    outcome = await db.transaction(async (tx) => {
      // 同時POST・別タブ・再読み込み後の再送をトランザクションアドバイザリロックで直列化し、二重Runを防ぐ。
      // 終端（succeeded/failed/unknown/cancelled）は activeConditions に含めないため、正当な再実行は妨げない。
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`)
      const [existing] = await tx.select().from(runs).where(and(...activeConditions))
        .orderBy(desc(runs.createdAt)).limit(1)
      if (existing) return { run: existing, deduplicated: true }

      const [run] = await tx.insert(runs).values({
        kind: 'ocr',
        sourceId,
        inputVersion: request.inputVersion,
        originalFileId: original.id,
        pageFrom,
        pageTo,
        status: 'pending',
        progressCurrent: 0,
        progressTotal,
        createdBy: actor.id,
      }).returning()
      const result = await tx.execute<{ id: string | number | null }>(
        sql`select siso.register_ocr_job(${run.id}::uuid) as id`,
      )
      const jobId = result.rows[0]?.id
      if (jobId === null || jobId === undefined) throw new Error('Job registration returned no id')
      return { run, deduplicated: false }
    })
  } catch (cause) {
    console.error('OCR Run の登録に失敗しました', cause instanceof Error ? cause.name : 'unknown')
    return error('RUN_REGISTRATION_FAILED', 'OCR Run を登録できませんでした', 503)
  }

  const dto: RunDto = toRunDto(outcome.run)
  return jsonResponse(dto, outcome.deduplicated ? 200 : 201)
})
