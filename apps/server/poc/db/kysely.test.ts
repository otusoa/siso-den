import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { betterAuth } from 'better-auth'
import { getMigrations } from 'better-auth/db/migration'
import { username } from 'better-auth/plugins/username'
import { Kysely, PostgresDialect, type Generated } from 'kysely'
import { Pool } from 'pg'

interface Tables {
  sources: { id: Generated<number>; current_version: Generated<number> }
  revisions: { source_id: number; version: number; body: string; metadata: { language: 'ja' } }
  citations: { id: Generated<number>; source_id: number; version: number }
}

const db = new Kysely<Tables>({
  dialect: new PostgresDialect({ pool: new Pool({
    connectionString: 'postgresql://siso_poc_app:poc_app_local@127.0.0.1:55432/siso_poc',
  }) }),
}).withSchema('siso_poc')
after(() => db.destroy())

test('Kysely 経由の認証スキーマを更新しても既存アカウントと新規ユーザー名認証が動く', async (t) => {
  const connectionString = 'postgresql://siso_poc_migrator:poc_migrator_local@127.0.0.1:55432/siso_poc'
  const namespace = 't02_auth_' + randomUUID().replaceAll('-', '')
  const admin = new Kysely({ dialect: new PostgresDialect({ pool: new Pool({ connectionString }) }) })
  await admin.schema.createSchema(namespace).execute()
  const candidate = new Kysely({ dialect: new PostgresDialect({
    pool: new Pool({ connectionString, options: '-c search_path=' + namespace }),
  }) })
  t.after(async () => {
    try {
      await candidate.destroy()
      await admin.schema.dropSchema(namespace).cascade().execute()
    } finally { await admin.destroy() }
  })
  const options = {
    database: { db: candidate, type: 'postgres' as const },
    secret: randomUUID() + randomUUID(),
    baseURL: 'https://siso-den.invalid',
    telemetry: { enabled: false },
    emailAndPassword: { enabled: true, autoSignIn: false },
  }
  await (await getMigrations(options)).runMigrations()
  const before = betterAuth(options)
  const password = 'PoC-only test password 016'
  const oldUser = await before.api.signUpEmail({ body: {
    name: '既存アカウント', email: 'old@siso-den.invalid', password,
  } })
  const upgraded = { ...options, plugins: [username()] }
  await (await getMigrations(upgraded)).runMigrations()
  const auth = betterAuth(upgraded)
  const existing = await auth.api.signInEmail({ body: { email: 'old@siso-den.invalid', password } })
  assert.equal(existing.user.id, oldUser.user.id)
  // Username プラグインの型推論が body に username を含めないため、実行時検証を優先してキャストする
  await auth.api.signUpEmail({ body: { name: '新規', email: 'new@siso-den.invalid', username: 'new_poc', password } as never })
  const signedIn = await auth.api.signInUsername({ body: { username: 'new_poc', password } })
  assert.ok(signedIn.token)
  const repeated = await getMigrations(upgraded)
  assert.deepEqual(repeated.toBeCreated, [])
  assert.deepEqual(repeated.toBeAdded, [])
})

test('Kysely でも同じ制約・トランザクション・競合判定が成立する', async () => {
  const { id } = await db.insertInto('sources').defaultValues().returning('id').executeTakeFirstOrThrow()
  const initial = { source_id: id, version: 1, body: '初版', metadata: { language: 'ja' as const } }
  await db.insertInto('revisions').values(initial).execute()
  await assert.rejects(db.insertInto('citations').values({ source_id: id, version: 2 }).execute(), { code: '23503' })
  await assert.rejects(db.transaction().execute(async (tx) => {
    await tx.updateTable('sources').set({ current_version: 2 }).where('id', '=', id).execute()
    await tx.insertInto('revisions').values(initial).execute()
  }), { code: '23505' })
  assert.equal((await db.selectFrom('sources').select('current_version').where('id', '=', id)
    .executeTakeFirstOrThrow()).current_version, 1)
  const save = (body: string) => db.transaction().execute(async (tx) => {
    const won = await tx.updateTable('sources').set({ current_version: 2 }).where('id', '=', id)
      .where('current_version', '=', 1).returning('id').executeTakeFirst()
    if (!won) return false
    await tx.insertInto('revisions').values({ ...initial, version: 2, body }).execute()
    return true
  })
  const outcomes = await Promise.all([save('校訂A'), save('校訂B')])
  assert.equal(outcomes.filter(Boolean).length, 1)
  const rows = await db.selectFrom('revisions').select('body').where('source_id', '=', id)
    .orderBy('version').execute()
  assert.deepEqual(rows.map(({ body }) => body), ['初版', outcomes[0] ? '校訂A' : '校訂B'])
})
