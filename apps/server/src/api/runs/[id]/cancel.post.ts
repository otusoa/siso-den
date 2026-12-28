import { and, eq, inArray } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { apiErrorSchema } from '@siso-den/shared'
import { z } from 'zod'
import { canCancelRun, canEditRevision, getAuth, mayRead } from '../../../auth/auth'
import { getDatabase } from '../../../db/connection'
import { runs, sources } from '../../../db/schema'
import { jsonResponse, toRunDto } from '../../../runs/dto'
import { C2_RUN_KIND } from '../../../c2/constants'
import { cancelC2Run } from '../../../c2/worker'
import { cancelTranslation } from '../../../worker/translation-task'

// OCR Run の取消 POST /api/runs/:id/cancel（詳細設計 §3.4）
const error = (code: string, message: string, status: number) => Response.json(
  apiErrorSchema.parse({ error: { code, message } }), { status, headers: { 'cache-control': 'no-store' } },
)
const notCancellable = () => error('RUN_NOT_CANCELLABLE', '終了済みのRunは取消できません', 409)

export default defineHandler(async (event) => {
  const auth = getAuth()
  const db = getDatabase()
  if (!auth || !db) return error('NOT_CONFIGURED', 'サーバー設定が不足しています', 503)

  const runId = z.uuid().safeParse(event.context.params?.id)
  if (!runId.success) return error('NOT_FOUND', '対象のRunが見つかりません', 404)

  const session = await auth.api.getSession({ headers: event.req.headers })
  const actor = session && { id: session.user.id, role: session.user.role, stopped: session.user.stopped }
  if (!session || !actor) return error('UNAUTHENTICATED', '認証が必要です', 401)

  const [found] = await db.select({ run: runs, visibility: sources.visibility }).from(runs)
    .innerJoin(sources, eq(sources.id, runs.sourceId))
    .where(eq(runs.id, runId.data))
  if (!found || !mayRead(actor, found.visibility)) return error('NOT_FOUND', '対象のRunが見つかりません', 404)
  if (!canCancelRun(actor, found.run.createdBy, found.visibility)
    || (found.run.kind === 'translate' && !canEditRevision(actor, found.visibility))) {
    return error('FORBIDDEN', 'このRunを取消す権限がありません', 403)
  }

  if (found.run.kind === C2_RUN_KIND || found.run.kind === 'translate') {
    const cancel = found.run.kind === 'translate' ? cancelTranslation : cancelC2Run
    if (await cancel(db.$client, runId.data)) {
      const [current] = await db.select().from(runs).where(eq(runs.id, runId.data))
      if (current) return jsonResponse(toRunDto(current))
    }
    return notCancellable()
  }

  // 条件付き更新: pending / running のときだけ cancelled にする
  const [cancelled] = await db.update(runs)
    .set({ status: 'cancelled', finalizedAt: new Date() })
    .where(and(eq(runs.id, runId.data), inArray(runs.status, ['pending', 'running'])))
    .returning()
  if (cancelled) {
    return jsonResponse(toRunDto(cancelled))
  }

  const [current] = await db.select().from(runs).where(eq(runs.id, runId.data))
  // 既に cancelled の場合は冪等に現在状態を返す
  if (current?.status === 'cancelled') {
    return jsonResponse(toRunDto(current))
  }
  return notCancellable()
})
