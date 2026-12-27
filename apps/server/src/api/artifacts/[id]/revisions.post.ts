import { defineHandler } from 'nitro'
import { apiErrorSchema, createEditorialRevisionRequestSchema } from '@siso-den/shared'
import { z } from 'zod'
import { authorizeSourceReader, readError } from '../../../auth/source-reader'
import { toArtifactDto } from '../../../editorial/dto'
import { createEditorialRevision } from '../../../editorial/service'
import { jsonResponse } from '../../../runs/dto'

// 機能5: 校訂の保存 POST /api/artifacts/:id/revisions（:id は基礎 ocr_alto のID・OCC付き）
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  const id = z.uuid().safeParse(event.context.params?.id)
  if (!id.success) return readError('NOT_FOUND', '対象のOCR成果が見つかりません', 404)
  if (!reader.actor) return readError('UNAUTHENTICATED', '認証が必要です', 401)

  let body: unknown
  try {
    body = await event.req.json()
  } catch {
    return readError('INVALID_REQUEST', 'リクエスト本体がJSONではありません', 400)
  }
  const parsed = createEditorialRevisionRequestSchema.safeParse(body)
  if (!parsed.success) return readError('INVALID_REQUEST', 'リクエストの形式が不正です', 400)

  try {
    const result = await createEditorialRevision(reader.db, {
      actor: reader.actor,
      baseArtifactId: id.data,
      text: parsed.data.text,
      baseVersionId: parsed.data.baseVersionId,
      ...(parsed.data.marks ? { marks: parsed.data.marks } : {}),
    })
    if (!result.ok) {
      return Response.json({
        ...apiErrorSchema.parse({ error: { code: result.code, message: result.message } }),
        ...(result.currentHeadArtifactId !== undefined ? { currentHeadArtifactId: result.currentHeadArtifactId } : {}),
      }, { status: result.status, headers: { 'cache-control': 'no-store' } })
    }
    return jsonResponse({ artifact: toArtifactDto(result.value, reader.actor.id, { headArtifactId: result.value.id }) }, 201)
  } catch (cause) {
    console.error('校訂の保存に失敗しました', cause instanceof Error ? cause.name : 'unknown')
    return readError('INTERNAL_ERROR', '校訂版を保存できませんでした', 500)
  }
})
