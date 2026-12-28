import { defineHandler } from 'nitro'
import { evaluationPreviewStatusDtoSchema } from '@siso-den/shared'
import { z } from 'zod'
import { authorizeSourceReader, readError } from '../../auth/source-reader'
import { getC2PreviewStatus } from '../../c2/preview-service'

// C2 Preview 取得 GET /api/evaluation-previews/:id（POST自動再送せず応答喪失時に消費先Runを照合する経路）
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  if (!reader.actor) return readError('UNAUTHENTICATED', '認証が必要です', 401)

  const id = z.uuid().safeParse(event.context.params?.id)
  if (!id.success) return readError('NOT_FOUND', '対象のPreviewが見つかりません', 404)

  const dto = await getC2PreviewStatus(reader.db.$client, reader.actor, id.data)
  if (!dto) return readError('NOT_FOUND', '対象のPreviewが見つかりません', 404)
  return Response.json(evaluationPreviewStatusDtoSchema.parse(dto), { headers: { 'cache-control': 'private, no-store' } })
})
