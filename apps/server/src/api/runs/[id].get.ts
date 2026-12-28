import { eq } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { apiErrorSchema, runDetailDtoSchema } from '@siso-den/shared'
import { z } from 'zod'
import { canEditRevision, getAuth, mayRead } from '../../auth/auth'
import { getDatabase } from '../../db/connection'
import { attempts, runs, sources } from '../../db/schema'
import { toRunDto } from '../../runs/dto'
import { C2_RUN_KIND } from '../../c2/constants'

const error = (code: string, message: string, status: number) => Response.json(
  apiErrorSchema.parse({ error: { code, message } }), { status, headers: { 'cache-control': 'no-store' } },
)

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
  if (found.run.kind === 'translate' && !canEditRevision(actor, found.visibility)) return error('NOT_FOUND', '対象のRunが見つかりません', 404)

  const rows = await db.select({
    id: attempts.id,
    seq: attempts.seq,
    provider: attempts.provider,
    outcome: attempts.outcome,
    result: attempts.result,
    createdAt: attempts.createdAt,
  }).from(attempts).where(eq(attempts.runId, runId.data)).orderBy(attempts.seq)

  const dto = runDetailDtoSchema.parse({
    ...toRunDto(found.run),
    attempts: rows.map((row) => ({
      ...row,
      // 評価Runの内部記録（送信前記録・来歴JSON）は公開Run詳細では返さない
      result: ['ocr_evaluate', 'translate', C2_RUN_KIND].includes(found.run.kind) ? null : row.result,
      createdAt: row.createdAt.toISOString(),
    })),
  })
  return Response.json(dto, { headers: { 'cache-control': 'no-store' } })
})
