import { and, eq, sql } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { apiErrorSchema, MAX_ORIGINAL_BYTES } from '@siso-den/shared'
import type { OriginalFileDto } from '@siso-den/shared'
import { getAuth, isAllowedWriteOrigin, isOwner } from '../../../auth/auth'
import { getDatabase } from '../../../db/connection'
import { originalFiles, sourceRevisions, sources } from '../../../db/schema'
import { getOcrConfig } from '../../../ocr/config'
import { pdfPageCount } from '../../../ocr/engine'
import { discardPublishedOriginal, discardStagedOriginal, OriginalIntegrityError, publishOriginal, stageOriginal, stagingPath, type ManifestEntry } from '../../../storage/originals'

// 機能2: 原典ファイル保存 POST /api/sources/:id/originals（owner限定・multipart: file + version）
// フローはT05実績: ステージング→検証→ファイル確定→DB参照確定。既存原典は上書きしない。
const error = (code: string, message: string, status: number) => Response.json(
  apiErrorSchema.parse({ error: { code, message } }), { status, headers: { 'cache-control': 'no-store' } },
)

export default defineHandler(async (event) => {
  const auth = getAuth()
  const db = getDatabase()
  const storageRoot = process.env.SISO_STORAGE_ROOT
  if (!auth || !db || !storageRoot) return error('NOT_CONFIGURED', 'サーバー設定が不足しています', 503)

  const sourceId = Number(/^\/api\/sources\/(\d+)\/originals$/.exec(new URL(event.req.url).pathname)?.[1])
  if (!Number.isInteger(sourceId) || sourceId < 1) return error('NOT_FOUND', '対象の史料が見つかりません', 404)

  const session = await auth.api.getSession({ headers: event.req.headers })
  const actor = session && { id: session.user.id, role: session.user.role, stopped: session.user.stopped }
  if (!session || !actor) return error('UNAUTHENTICATED', '認証が必要です', 401)
  if (!isOwner(actor)) return error('FORBIDDEN', '原典の保存にはオーナー権限が必要です', 403)
  if (!isAllowedWriteOrigin(event.req)) return error('FORBIDDEN', 'このサイトから原典を保存できません', 403)

  const configuredLimit = Number(process.env.SISO_ORIGINAL_MAX_BYTES)
  const maxBytes = Number.isSafeInteger(configuredLimit) && configuredLimit > 0
    ? Math.min(configuredLimit, MAX_ORIGINAL_BYTES)
    : MAX_ORIGINAL_BYTES
  const maxBodyBytes = maxBytes + 64 * 1024
  // multipart: file + version
  let form: FormData | undefined
  let received = 0
  if (Number(event.req.headers.get('content-length')) > maxBodyBytes) {
    return error('size_limit', '原典ファイルが大きすぎます', 413)
  }
  const reader = event.req.body?.getReader()
  try {
    const body = reader && new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          return
        }
        received += value.byteLength
        // 受信元の接続は破棄せず、解析を打ち切って413を返す。
        if (received > maxBodyBytes) controller.close()
        else controller.enqueue(value)
      },
    })
    form = await new Response(body, { headers: { 'content-type': event.req.headers.get('content-type') ?? '' } }).formData()
  } catch {
    // 上限超過・破損したmultipart・転送中断を、解析結果と受信サイズで判定する。
  } finally {
    reader?.releaseLock()
  }
  if (received > maxBodyBytes) return error('size_limit', '原典ファイルが大きすぎます', 413)
  if (!form) return error('INVALID_REQUEST', 'multipart/form-data が必要です', 400)
  const file = form.get('file')
  const version = Number(form.get('version'))
  if (!(file instanceof File) || !Number.isInteger(version) || version < 1) {
    return error('INVALID_REQUEST', 'file と version が必要です', 400)
  }
  if (file.size > maxBytes) return error('size_limit', '原典ファイルが大きすぎます', 413)

  const filename = Array.from((file.name.split(/[/\\]/).pop() ?? '').replace(/[\p{Cc}\p{Cf}]/gu, '').trim())
    .slice(0, 255).join('')
  const mimeType = file.type.toLowerCase()
  const pdfHeader = /^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(await file.slice(0, 10).text())
  const isPdf = form.get('format') === 'pdf' || mimeType === 'application/pdf' || /\.pdf$/i.test(file.name) || pdfHeader
  if (isPdf && mimeType !== 'application/pdf') return error('unsupported_media_type', 'PDF形式のファイルを選択してください', 415)
  if (isPdf && (!pdfHeader || !/startxref\s+\d+\s+%%EOF[\x00\t\n\r\f ]*$/.test(await file.slice(-4096).text()))) {
    return error('invalid_pdf', '完全なPDFファイルを選択してください', 422)
  }

  const [source] = await db.select().from(sources).where(eq(sources.id, sourceId))
  if (!source) return error('NOT_FOUND', '対象の史料が見つかりません', 404)
  const [revision] = await db.select().from(sourceRevisions)
    .where(and(eq(sourceRevisions.sourceId, sourceId), eq(sourceRevisions.version, version)))
  if (!revision) return error('REVISION_NOT_FOUND', '対象の版が見つかりません', 404)

  let entry: ManifestEntry | undefined
  let published: ManifestEntry | undefined
  try {
    const staged = await stageOriginal(storageRoot, new Uint8Array(await file.arrayBuffer()))
    entry = staged
    if (isPdf) {
      try {
        await pdfPageCount(stagingPath(storageRoot, staged.id), getOcrConfig(), event.req.signal)
      } catch {
        return error('invalid_pdf', 'PDFのページを読み取れませんでした。PDFとサーバーの描画設定を確認してください', 422)
      }
    }
    if (event.req.signal.aborted) return error('UPLOAD_INTERRUPTED', 'アップロードが中断されました', 400)
    // 一意制約で重複を判定し、原典を確定してからDB参照をコミットする。
    const record = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${staged.id}, 0))`)
      const [inserted] = await tx.insert(originalFiles).values({
        id: staged.id,
        sourceId,
        version,
        filename: !filename || filename === '.' || filename === '..' ? (isPdf ? 'original.pdf' : 'original') : filename,
        size: staged.size,
        sha256: staged.sha256,
        mimeType: mimeType || 'application/octet-stream',
      }).onConflictDoNothing({
        target: [originalFiles.sourceId, originalFiles.version, originalFiles.sha256],
      }).returning()
      if (inserted) {
        await publishOriginal(storageRoot, staged)
        published = staged
      }
      return inserted
    })
    if (!record) return error('duplicate', '同じ内容の原典が既に登録されています', 409)

    const dto: OriginalFileDto = {
      id: record.id,
      sourceId: record.sourceId,
      version: record.version,
      filename: record.filename,
      size: record.size,
      sha256: record.sha256,
      mimeType: record.mimeType,
      createdAt: record.createdAt.toISOString(),
    }
    return Response.json(dto, { status: 201, headers: { 'cache-control': 'no-store' } })
  } catch (cause) {
    if (published) {
      const candidate = published
      try {
        await db.transaction(async (tx) => {
          // コミット応答が失われた場合も、元の処理が終了してから参照を確認する。
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${candidate.id}, 0))`)
          const [record] = await tx.select({ id: originalFiles.id }).from(originalFiles).where(eq(originalFiles.id, candidate.id))
          if (!record) await discardPublishedOriginal(storageRoot, candidate)
        })
      } catch {
        console.error('原典の保存結果を照合できませんでした', candidate.id)
      }
    }
    if (cause instanceof OriginalIntegrityError) return error('hash_mismatch', '原典ファイルの整合性を確認できませんでした', 422)
    return error('ORIGINAL_SAVE_FAILED', '原典を保存できませんでした。時間をおいて再試行してください', 503)
  } finally {
    if (entry) {
      const staged = entry
      await discardStagedOriginal(storageRoot, staged).catch(() => {
        console.error('原典の一時ファイルを削除できませんでした', staged.id)
      })
    }
  }
})
