import { inArray } from 'drizzle-orm'
import { sourceVisibilitySchema } from '@siso-den/shared'
import { sources } from '../db/schema'
import { getDatabase } from '../db/connection'
import { getAuth, mayRead } from './auth'

export const privateHeaders = { 'cache-control': 'private, no-store' }

export function readError(code: string, message: string, status: number) {
  return Response.json({ error: { code, message } }, { status, headers: privateHeaders })
}

export function sourceNotFound() {
  return readError('NOT_FOUND', '対象が見つかりません', 404)
}

export function revisionNumber(value: string | undefined) {
  if (!value || !/^[1-9]\d*$/.test(value)) return undefined
  const number = Number(value)
  return number <= 2147483647 ? number : undefined
}

export async function authorizeSourceReader(request: Request) {
  const auth = getAuth()
  const db = getDatabase()
  if (!auth || !db) return readError('NOT_CONFIGURED', 'サーバー設定が不足しています', 503)
  const session = await auth.api.getSession({ headers: request.headers })
  const actor = session?.user
    ? { id: session.user.id, role: session.user.role, stopped: session.user.stopped }
    : undefined
  const visible = sourceVisibilitySchema.options.filter((visibility) => mayRead(actor, visibility))
  if (!visible.length) return readError('UNAUTHENTICATED', '有効なセッションが必要です', 401)
  return { db, canRead: inArray(sources.visibility, visible), actor }
}
