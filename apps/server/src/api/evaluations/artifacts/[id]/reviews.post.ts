import { defineHandler } from 'nitro'
import { evaluationReviewDtoSchema, recordEvaluationReviewRequestSchema } from '@siso-den/shared'
import { z } from 'zod'
import { authorizeSourceReader, readError } from '../../../../auth/source-reader'
import { EvaluationError } from '../../../../evaluation/input'
import { recordEvaluationReview } from '../../../../evaluation/service'
import { jsonResponse } from '../../../../runs/dto'

// 人間の確認記録の追記 POST /api/evaluations/artifacts/:id/reviews（評価成果自体は変更せず別Artifactとして追記）
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  if (!reader.actor) return readError('UNAUTHENTICATED', '認証が必要です', 401)

  const id = z.uuid().safeParse(event.context.params?.id)
  if (!id.success) return readError('NOT_FOUND', '対象の評価成果が見つかりません', 404)

  let body: unknown
  try {
    body = await event.req.json()
  } catch {
    return readError('INVALID_REQUEST', 'リクエスト本体がJSONではありません', 400)
  }
  const parsed = recordEvaluationReviewRequestSchema.safeParse(body)
  if (!parsed.success) return readError('INVALID_REQUEST', 'リクエストの形式が不正です', 400)

  try {
    const created = await recordEvaluationReview(reader.db, {
      actor: reader.actor, artifactId: id.data, review: parsed.data,
    })
    return jsonResponse(evaluationReviewDtoSchema.parse(created), 201)
  } catch (cause) {
    if (cause instanceof EvaluationError) return readError(cause.code, cause.message, cause.status)
    console.error('評価確認記録の保存に失敗しました', cause instanceof Error ? cause.name : 'unknown')
    return readError('INTERNAL_ERROR', '確認記録を保存できませんでした', 500)
  }
})
