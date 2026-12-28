import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { username } from 'better-auth/plugins/username'
import { eq } from 'drizzle-orm'
import { APIError } from 'better-auth/api'
import { z } from 'zod'
import { getDatabase } from '../db/connection.ts'
import * as schema from './schema.ts'

// 製品用Better Auth（0004実績の昇格）。ハンドラは /api/auth で受け、
// 招待・オーナーブートストラップは別モジュール (owner.ts) で行う。
export const roleSchema = z.enum(['owner', 'researcher', 'member'])
export type Actor = { id: string; role: string; stopped: boolean }

export type Database = NonNullable<ReturnType<typeof getDatabase>>

export function createAuth(db: Database, config: { origin: string; secret: string }) {
  const auth = betterAuth({
    baseURL: config.origin,
    basePath: '/api/auth',
    secret: config.secret,
    telemetry: { enabled: false },
    database: drizzleAdapter(db, { provider: 'pg', schema, transaction: false }),
    emailAndPassword: { enabled: true, autoSignIn: false, minPasswordLength: 15 },
    plugins: [username()],
    session: { cookieCache: { enabled: false } },
    user: { additionalFields: {
      role: { type: 'string', input: false, defaultValue: 'member' },
      stopped: { type: 'boolean', input: false, defaultValue: false },
    } },
    databaseHooks: {
      session: { create: { before: async (session) => {
        // 停止済みユーザーの新規セッションを拒絶する（0005実績の昇格）
        const [found] = await db.select({ stopped: schema.user.stopped }).from(schema.user)
          .where(eq(schema.user.id, session.userId))
        if (!found || found.stopped) throw new APIError('FORBIDDEN')
      } } },
    },
    rateLimit: { enabled: true, window: 60, max: 25, customRules: {
      '/sign-in/username': { window: 60, max: 10 },
    } },
  })
  return auth
}

let auth: ReturnType<typeof createAuth> | undefined

export function getAuth() {
  const origin = process.env.SISO_AUTH_ORIGIN
  const secret = process.env.SISO_AUTH_SECRET
  if (!origin && !secret) return undefined
  const db = getDatabase()
  if (!origin || !secret || secret.length < 32 || !db) {
    throw new Error('製品認証の設定が不足しています（SISO_AUTH_ORIGIN / SISO_AUTH_SECRET / SISO_DATABASE_URL）')
  }
  auth ??= createAuth(db, { origin, secret })
  return auth
}

// 可視性判定（権限表 §2）。visibility は「閲覧に必要な最低ロール」。
export function mayRead(actor: Actor | undefined, visibility: 'member' | 'researcher' | 'owner') {
  const parsed = roleSchema.safeParse(actor?.role)
  if (!actor || actor.stopped || !parsed.success) return false
  if (visibility === 'member') return true
  if (visibility === 'owner') return parsed.data === 'owner'
  return parsed.data === 'owner' || parsed.data === 'researcher'
}

export function isOwner(actor: Actor | undefined) {
  return roleSchema.safeParse(actor?.role).data === 'owner' && !actor?.stopped
}

export function isAllowedWriteOrigin(request: Request) {
  const origin = request.headers.get('origin')
  return origin === null || origin === new URL(process.env.SISO_AUTH_ORIGIN!).origin
}

// OCR実行要求の権限（詳細設計 §2: researcher/owner かつ閲覧権限あり）。APIとWorker再評価で共用する。
export function canRequestOcr(actor: Actor | undefined, visibility: 'member' | 'researcher' | 'owner') {
  const parsed = roleSchema.safeParse(actor?.role)
  return mayRead(actor, visibility) && parsed.success && (parsed.data === 'owner' || parsed.data === 'researcher')
}

// OCR Runの取消権限（詳細設計 §3.4: 作成者本人または owner、かつ閲覧権限あり）
export function canCancelRun(actor: Actor | undefined, createdBy: string, visibility: 'member' | 'researcher' | 'owner') {
  return mayRead(actor, visibility) && (isOwner(actor) || actor?.id === createdBy)
}

// 機能5: 校訂の編集・保存と正式採用の権限（権限表 §2: researcher/owner かつ閲覧権限あり。member不可）
export function canEditRevision(actor: Actor | undefined, visibility: 'member' | 'researcher' | 'owner') {
  return canRequestOcr(actor, visibility)
}

export function canAdoptRevision(actor: Actor | undefined, visibility: 'member' | 'researcher' | 'owner') {
  return canRequestOcr(actor, visibility)
}
