import { and, eq } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { apiErrorSchema } from '@siso-den/shared'
import type { OriginalFileDto } from '@siso-den/shared'
import { getAuth, isOwner } from '../../../auth/auth'
import { getDatabase } from '../../../db/connection'
import { originalFiles, sourceRevisions, sources } from '../../../db/schema'
import { discardStagedOriginal, OriginalIntegrityError, publishOriginal, stageOriginal } from '../../../storage/originals'

// 機能2: 原典ファイル保存 POST /api/sources/:id/originals（owner限定・multipart: file + version）
// フローはT05実績: ステージング→検証→ファイル確定→DB参照確定。既存原典は上書きしない。
const MAX_BYTES = 512 * 1024 * 1024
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

  // multipart: file + version
  let form: FormData
  try {
    form = await event.req.formData()
  } catch {
    return error('INVALID_REQUEST', 'multipart/form-data が必要です', 400)
  }
  const file = form.get('file')
  const version = Number(form.get('version'))
  if (!(file instanceof File) || !Number.isInteger(version) || version < 1) {
    return error('INVALID_REQUEST', 'file と version が必要です', 400)
  }
  if (file.size > MAX_BYTES) return error('size_limit', '原典ファイルが大きすぎます', 413)

  const [source] = await db.select().from(sources).where(eq(sources.id, sourceId))
  if (!source) return error('NOT_FOUND', '対象の史料が見つかりません', 404)
  const [revision] = await db.select().from(sourceRevisions)
    .where(and(eq(sourceRevisions.sourceId, sourceId), eq(sourceRevisions.version, version)))
  if (!revision) return error('REVISION_NOT_FOUND', '対象の版が見つかりません', 404)

  const bytes = new Uint8Array(await file.arrayBuffer())
  const entry = await stageOriginal(storageRoot, bytes)
  try {
    // 一意制約で重複を判定し、原典を確定してからDB参照をコミットする。
    const record = await db.transaction(async (tx) => {
      const [inserted] = await tx.insert(originalFiles).values({
        id: entry.id,
        sourceId,
        version,
        filename: file.name,
        size: entry.size,
        sha256: entry.sha256,
        mimeType: file.type || 'application/octet-stream',
      }).onConflictDoNothing({
        target: [originalFiles.sourceId, originalFiles.version, originalFiles.sha256],
      }).returning()
      if (inserted) await publishOriginal(storageRoot, entry)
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
    if (cause instanceof OriginalIntegrityError) return error('hash_mismatch', '原典ファイルの整合性を確認できませんでした', 422)
    throw cause
  } finally {
    await discardStagedOriginal(storageRoot, entry).catch((cause: unknown) => {
      console.error('原典の一時ファイルを削除できませんでした', entry.id, cause)
    })
  }
})
