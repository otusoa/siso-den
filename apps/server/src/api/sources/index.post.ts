import { defineHandler } from 'nitro'
import { createSourceRequestSchema, apiErrorSchema } from '@siso-den/shared'
import type { SourceDto } from '@siso-den/shared'
import { getAuth, isOwner } from '../../auth/auth'
import { getDatabase } from '../../db/connection'
import { sourceRevisions, sources } from '../../db/schema'

// 機能1: 史料登録 POST /api/sources（owner限定・権限表 §2）
const error = (code: string, message: string, status: number) => Response.json(
  apiErrorSchema.parse({ error: { code, message } }), { status, headers: { 'cache-control': 'no-store' } },
)

export default defineHandler(async (event) => {
  const auth = getAuth()
  const db = getDatabase()
  if (!auth || !db) return error('NOT_CONFIGURED', 'サーバー設定が不足しています', 503)

  const session = await auth.api.getSession({ headers: event.req.headers })
  const actor = session && { id: session.user.id, role: session.user.role, stopped: session.user.stopped }
  if (!session || !actor) return error('UNAUTHENTICATED', '認証が必要です', 401)
  if (!isOwner(actor)) return error('FORBIDDEN', '史料の登録にはオーナー権限が必要です', 403)

  let request: unknown
  try {
    request = await event.req.json()
  } catch {
    return error('INVALID_REQUEST', 'リクエスト本体がJSONではありません', 400)
  }
  const parsed = createSourceRequestSchema.safeParse(request)
  if (!parsed.success) return error('INVALID_REQUEST', 'リクエストの形式が不正です', 400)

  // 初期版 (version=1) を同一トランザクションで作成する（詳細設計 §1.1）
  const created = await db.transaction(async (tx) => {
    const [source] = await tx.insert(sources).values({
      title: parsed.data.title,
      visibility: parsed.data.visibility,
    }).returning()
    await tx.insert(sourceRevisions).values({
      sourceId: source.id,
      version: 1,
      body: '',
      metadata: parsed.data.initialMetadata ?? {},
    })
    return source
  })

  const dto: SourceDto = {
    id: created.id,
    title: created.title,
    visibility: created.visibility,
    currentVersion: created.currentVersion,
    createdAt: created.createdAt.toISOString(),
    updatedAt: created.updatedAt.toISOString(),
  }
  return Response.json(dto, { status: 201, headers: { 'cache-control': 'no-store' } })
})
