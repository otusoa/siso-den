import { defineHandler } from 'nitro'
import { adoptArtifactRequestSchema, adoptArtifactResponseSchema, apiErrorSchema } from '@siso-den/shared'
import { z } from 'zod'
import { authorizeSourceReader, readError } from '../../../auth/source-reader'
import { adoptEditorialRevision } from '../../../editorial/service'
import { jsonResponse } from '../../../runs/dto'

// 機能5: 正式採用 POST /api/artifacts/:id/adopt（:id は校訂版 ocr_revised のID）
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  const id = z.uuid().safeParse(event.context.params?.id)
  if (!id.success) return readError('NOT_FOUND', '対象の校訂版が見つかりません', 404)
  if (!reader.actor) return readError('UNAUTHENTICATED', '認証が必要です', 401)

  let body: unknown
  try {
    body = await event.req.json()
  } catch {
    return readError('INVALID_REQUEST', 'リクエスト本体がJSONではありません', 400)
  }
  const parsed = adoptArtifactRequestSchema.safeParse(body)
  if (!parsed.success) return readError('INVALID_REQUEST', 'リクエストの形式が不正です', 400)

  try {
    const result = await adoptEditorialRevision(reader.db, {
      actor: reader.actor,
      artifactId: id.data,
      expectedSourceVersion: parsed.data.expectedSourceVersion,
    })
    if (!result.ok) {
      return Response.json(
        apiErrorSchema.parse({ error: { code: result.code, message: result.message } }),
        { status: result.status, headers: { 'cache-control': 'no-store' } },
      )
    }
    const { revision, adoption } = result.value
    const dto = adoptArtifactResponseSchema.parse({
      revision: { ...revision, createdAt: revision.createdAt.toISOString() },
      adoption: {
        artifactId: adoption.artifactId,
        version: adoption.version,
        createdAt: adoption.createdAt.toISOString(),
      },
    })
    return jsonResponse(dto)
  } catch (cause) {
    console.error('校訂版の採用に失敗しました', cause instanceof Error ? cause.name : 'unknown')
    return readError('INTERNAL_ERROR', '校訂版を採用できませんでした', 500)
  }
})
