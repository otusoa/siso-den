import { and, eq } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { apiErrorSchema, createEvaluationRunRequestSchema, evaluationInputPreviewSchema, runDtoSchema } from '@siso-den/shared'
import { ZodError, z } from 'zod'
import { canRequestOcr } from '../../../auth/auth'
import { authorizeSourceReader, readError, revisionNumber } from '../../../auth/source-reader'
import { budgets, sourceRevisions, sources } from '../../../db/schema'
import { buildEvaluationInput, EvaluationError } from '../../../evaluation/input'
import { startProductEvaluation } from '../../../evaluation/service'
import { jsonResponse, toRunDto } from '../../../runs/dto'

// 評価Runの手動作成 POST /api/sources/:id/evaluation-runs
// クライアントからは原典・OCR Run・対象領域の指定のみを受け、画像・文字列・座標の構成はサーバー側で行う。
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  if (!reader.actor) return readError('UNAUTHENTICATED', '認証が必要です', 401)

  const storageRoot = process.env.SISO_STORAGE_ROOT
  if (!storageRoot) return readError('NOT_CONFIGURED', 'サーバー設定が不足しています', 503)

  const sourceId = revisionNumber(event.context.params?.id)
  if (!sourceId) return readError('NOT_FOUND', '対象の史料が見つかりません', 404)

  const [source] = await reader.db.select().from(sources).where(and(eq(sources.id, sourceId), reader.canRead))
  if (!source) return readError('NOT_FOUND', '対象の史料が見つかりません', 404)
  if (!canRequestOcr(reader.actor, source.visibility)) {
    return readError('FORBIDDEN', '評価の実行には研究者またはオーナー権限が必要です', 403)
  }

  let body: unknown
  try {
    body = await event.req.json()
  } catch {
    return readError('INVALID_REQUEST', 'リクエスト本体がJSONではありません', 400)
  }
  const parsed = createEvaluationRunRequestSchema.safeParse(body)
  if (!parsed.success) return readError('INVALID_REQUEST', 'リクエストの形式が不正です', 400)

  const [revision] = await reader.db.select({ version: sourceRevisions.version }).from(sourceRevisions)
    .where(and(eq(sourceRevisions.sourceId, sourceId), eq(sourceRevisions.version, parsed.data.inputVersion)))
  if (!revision) return readError('REVISION_NOT_FOUND', '対象の版が見つかりません', 404)

  try {
    const configuredBudget = z.uuid().safeParse(process.env.SISO_C1_EVALUATION_BUDGET_ID)
    if (!configuredBudget.success) return readError('EVALUATION_BUDGET_UNAVAILABLE', '評価用の予算枠が設定されていません', 503)
    const [budget] = await reader.db.select({ id: budgets.id }).from(budgets).where(eq(budgets.id, configuredBudget.data))
    if (!budget) return readError('EVALUATION_BUDGET_UNAVAILABLE', '評価用の予算枠を確認できません', 503)
    const request = { ...parsed.data, budgetId: budget.id }
    if (new URL(event.req.url).searchParams.get('preview') === 'true') {
      const manifest = await buildEvaluationInput(reader.db, { ...request, sourceId }, { storageRoot })
      return jsonResponse(evaluationInputPreviewSchema.parse({ regions: manifest.regions }))
    }
    const run = await startProductEvaluation(
      reader.db,
      { actor: reader.actor, sourceId, request },
      { storageRoot },
    )
    return jsonResponse(runDtoSchema.parse(toRunDto(run)), 201)
  } catch (cause) {
    if (cause instanceof EvaluationError) {
      return Response.json(apiErrorSchema.parse({ error: { code: cause.code, message: cause.message } }), {
        status: cause.status, headers: { 'cache-control': 'private, no-store' },
      })
    }
    if (cause instanceof ZodError) return readError('INVALID_REQUEST', 'リクエストの形式が不正です', 400)
    console.error('評価 Run の登録に失敗しました', cause instanceof Error ? cause.name : 'unknown')
    return readError('RUN_REGISTRATION_FAILED', '評価 Run を登録できませんでした', 500)
  }
})
