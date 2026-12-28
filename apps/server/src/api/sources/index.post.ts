import { defineHandler } from 'nitro'
import { createHash } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { createSourceRequestSchema, apiErrorSchema } from '@siso-den/shared'
import type { SourceDto } from '@siso-den/shared'
import { getAuth, isAllowedWriteOrigin, isOwner } from '../../auth/auth'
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
  if (!isAllowedWriteOrigin(event.req)) return error('FORBIDDEN', 'このサイトから史料を登録できません', 403)

  let request: unknown
  try {
    request = await event.req.json()
  } catch {
    return error('INVALID_REQUEST', 'リクエスト本体がJSONではありません', 400)
  }
  const parsed = createSourceRequestSchema.safeParse(request)
  if (!parsed.success) return error('INVALID_REQUEST', 'リクエストの形式が不正です', 400)
  const key = event.req.headers.get('idempotency-key')
  if (key !== null && !/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.test(key)) {
    return error('INVALID_REQUEST', '登録の再試行キーが不正です', 400)
  }
  const metadata = { ...parsed.data.initialMetadata }
  const marker = '_sisoSourceRegistration'
  if (Object.hasOwn(metadata, marker)) return error('INVALID_REQUEST', '予約済みの書誌項目が含まれています', 400)
  const token = key && createHash('sha256').update(JSON.stringify([actor.id, key.toLowerCase()])).digest('hex')

  // 初期版 (version=1) を同一トランザクションで作成する（詳細設計 §1.1）
  const created = await db.transaction(async (tx) => {
    if (token) {
      // 同じ登録の同時リクエストは、初版が確定してから既存の史料を返す。
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${token}, 0))`)
      const [existing] = await tx.select({ source: sources }).from(sourceRevisions)
        .innerJoin(sources, eq(sources.id, sourceRevisions.sourceId))
        .where(sql`${sourceRevisions.version} = 1 and ${sourceRevisions.metadata}->>${marker}::text = ${token}`)
        .limit(1)
      if (existing) return { source: existing.source, version: 1 }
      metadata[marker] = token
    }
    const [source] = await tx.insert(sources).values({
      title: parsed.data.title,
      visibility: parsed.data.visibility,
    }).returning()
    await tx.insert(sourceRevisions).values({
      sourceId: source.id,
      version: 1,
      body: '',
      metadata,
    })
    return { source, version: source.currentVersion }
  }).catch(() => undefined)
  if (!created) return error('SOURCE_SAVE_FAILED', '史料の登録結果を確認できませんでした。同じ内容で再試行してください', 503)

  const dto: SourceDto = {
    id: created.source.id,
    title: created.source.title,
    visibility: created.source.visibility,
    currentVersion: created.version,
    createdAt: created.source.createdAt.toISOString(),
    updatedAt: created.source.updatedAt.toISOString(),
  }
  return Response.json(dto, { status: 201, headers: { 'cache-control': 'no-store' } })
})
