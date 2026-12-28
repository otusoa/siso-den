import { defineHandler } from 'nitro'
import { evaluationPreviewIssuedDtoSchema } from '@siso-den/shared'
import { authorizeSourceReader, readError, revisionNumber } from '../../../auth/source-reader'
import { createC2Preview } from '../../../c2/preview-service'

// C2専用 Preview 発行 POST /api/sources/:id/evaluation-previews
// C1の POST /api/sources/:id/evaluation-runs?preview=true（stateless確認）とは別責務・別経路。
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  if (!reader.actor) return readError('UNAUTHENTICATED', '認証が必要です', 401)
  const sourceId = revisionNumber(event.context.params?.id)
  if (!sourceId) return readError('NOT_FOUND', '対象の史料が見つかりません', 404)

  const storageRoot = process.env.SISO_STORAGE_ROOT
  if (!storageRoot) return readError('NOT_CONFIGURED', 'サーバー設定が不足しています', 503)

  let body: unknown
  try { body = await event.req.json() } catch { return readError('INVALID_REQUEST', 'リクエスト本体がJSONではありません', 400) }

  try {
    const result = await createC2Preview(reader.db.$client, reader.actor, sourceId, body, { storageRoot })
    if (result.status === 201) {
      return Response.json(evaluationPreviewIssuedDtoSchema.parse(result.body), { status: 201, headers: { 'cache-control': 'private, no-store' } })
    }
    const code = typeof result.body.code === 'string' ? result.body.code : 'TRANSFER_PREVIEW_DENIED'
    const safeMessage = code === 'INVALID_REQUEST' ? 'リクエストの形式が不正です'
      : code === 'TRANSFER_PREVIEW_DENIED' ? '権利またはProvider条件により外部送信Previewを発行できません'
        : '外部送信Previewを発行できませんでした'
    return readError(code, safeMessage, result.status)
  } catch (cause) {
    console.error('C2 Preview の発行に失敗しました', cause instanceof Error ? cause.name : 'unknown')
    return readError('PREVIEW_ISSUE_FAILED', '外部送信Previewの発行に失敗しました', 500)
  }
})
