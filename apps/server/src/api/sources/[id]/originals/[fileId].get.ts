import { and, eq } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { z } from 'zod'
import { authorizeSourceReader, privateHeaders, readError, revisionNumber, sourceNotFound } from '../../../../auth/source-reader'
import { originalFiles, sources } from '../../../../db/schema'
import { openVerifiedOriginal } from '../../../../storage/originals'

export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  const id = revisionNumber(event.context.params?.id)
  const fileId = z.uuid().safeParse(event.context.params?.fileId)
  if (!id || !fileId.success) return sourceNotFound()
  const [original] = await reader.db.select({
    id: originalFiles.id,
    size: originalFiles.size,
    sha256: originalFiles.sha256,
    filename: originalFiles.filename,
  }).from(originalFiles).innerJoin(sources, eq(sources.id, originalFiles.sourceId))
    .where(and(eq(sources.id, id), eq(originalFiles.id, fileId.data), reader.canRead))
  if (!original) return sourceNotFound()

  const root = process.env.SISO_STORAGE_ROOT
  if (!root) return readError('NOT_CONFIGURED', 'サーバー設定が不足しています', 503)
  try {
    const filename = encodeURIComponent(Buffer.from(original.filename).toString('utf8')).replace(/['()*]/g,
      (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase())
    const stream = await openVerifiedOriginal(root, original)
    return new Response(stream, { headers: {
      ...privateHeaders,
      'content-type': 'application/octet-stream',
      'content-disposition': "attachment; filename*=UTF-8''" + filename,
      'content-length': String(original.size),
      'x-content-type-options': 'nosniff',
    } })
  } catch {
    return readError('ORIGINAL_UNAVAILABLE', '原典ファイルを取得できませんでした', 503)
  }
})
