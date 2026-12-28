import { defineHandler } from 'nitro'
import { confirmEvaluationPreviewResponseSchema } from '@siso-den/shared'
import { z } from 'zod'
import { authorizeSourceReader, readError } from '../../../auth/source-reader'
import { confirmC2Preview } from '../../../c2/preview-service'

// Consent・実行確定 POST /api/evaluation-previews/:id/confirm
// body は previewDigest と consentAccepted:true のみ。自動POST再送はクライアント側でも行わない。
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  if (!reader.actor) return readError('UNAUTHENTICATED', '認証が必要です', 401)

  const id = z.uuid().safeParse(event.context.params?.id)
  if (!id.success) return readError('NOT_FOUND', '対象のPreviewが見つかりません', 404)

  let body: unknown
  try { body = await event.req.json() } catch { return readError('INVALID_REQUEST', 'リクエスト本体がJSONではありません', 400) }

  try {
    const idem = event.req.headers.get('idempotency-key') ?? undefined
    const result = await confirmC2Preview(reader.db.$client, { previewId: id.data, actor: reader.actor, body, idempotencyKey: idem })
    if (result.status === 200 || result.status === 201) {
      return Response.json(confirmEvaluationPreviewResponseSchema.parse(result.body), { status: result.status, headers: { 'cache-control': 'private, no-store' } })
    }
    const code = typeof result.body.code === 'string' ? result.body.code : 'CONFIRM_DENIED'
    const message = code === 'ALREADY_CONSUMED' ? 'この同意は既に使用済みです。画面を再読み込みして実行履歴を確認してください'
      : code === 'PREVIEW_EXPIRED' ? 'Previewの有効期限が切れています。新しいPreviewを作成してください'
        : '実行を確定できませんでした'
    return readError(code, message, result.status)
  } catch (cause) {
    console.error('C2 Confirm に失敗しました', cause instanceof Error ? cause.name : 'unknown')
    return readError('CONFIRM_FAILED', '実行確定の処理に失敗しました。再送せず履歴を確認してください', 500)
  }
})
