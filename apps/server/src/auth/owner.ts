import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { username } from 'better-auth/plugins/username'
import { z } from 'zod'
import type { Database } from './auth.ts'
import * as schema from './schema.ts'

// 初期オーナーのブートストラップ（0004実績の昇格）。
// 二重実行防止は bootstrap テーブルとアドバイザリロックで保証する。
const credential = z.object({
  username: z.string().trim().min(3).max(30).regex(/^[a-zA-Z0-9_.]+$/).transform((value) => value.toLowerCase()),
  password: z.string().min(15).max(128),
}).strict()

export async function initializeOwner(db: Database, config: { origin: string; secret: string }, input: unknown) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(73502)`)
    const [existing] = await tx.select().from(schema.bootstrap).where(eq(schema.bootstrap.key, 'initial-owner'))
    if (existing) return
    const parsed = credential.parse(input)
    // トランザクション内の接続で登録するため、ここだけ別インスタンスを構築する
    const auth = betterAuth({
      baseURL: config.origin,
      basePath: '/api/auth',
      secret: config.secret,
      telemetry: { enabled: false },
      database: drizzleAdapter(tx, { provider: 'pg', schema, transaction: false }),
      emailAndPassword: { enabled: true, autoSignIn: false, minPasswordLength: 15 },
      plugins: [username()],
      session: { cookieCache: { enabled: false } },
      user: { additionalFields: {
        role: { type: 'string', input: false, defaultValue: 'member' },
        stopped: { type: 'boolean', input: false, defaultValue: false },
      } },
    })
    const { user } = await auth.api.signUpEmail({ body: {
      ...parsed, name: parsed.username, email: `${randomUUID()}@siso-den.invalid`,
    } })
    await tx.update(schema.user).set({ role: 'owner' }).where(eq(schema.user.id, user.id))
    await tx.insert(schema.bootstrap).values({ key: 'initial-owner' })
    return user.id
  })
}
