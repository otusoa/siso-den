import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeWorkerUtils, runOnce } from 'graphile-worker'
import { z } from 'zod'
import { after, before, test } from 'node:test'
import { and, eq } from 'drizzle-orm'
import { openPocDatabase } from '../../src/db/poc-connection.ts'
import { createPocAuth } from './auth.ts'
import { account, authorizationRun, invite, session, user } from './schema.ts'
import { originalFiles, sources } from '../db/schema.ts'
import { originalPath, publishOriginal, stageOriginal } from '../storage/originals.ts'

const database = openPocDatabase('postgresql://siso_poc_migrator:poc_migrator_local@127.0.0.1:55432/siso_poc')
const db = database.db
const origin = 'https://siso-den.invalid'
const storageRoot = await mkdtemp(join(tmpdir(), 'siso-t06-'))
const auth = createPocAuth(db, { origin, secret: randomUUID() + randomUUID(), storageRoot })
const password = 'PoC-only test password 016'
const owner = { username: 't06_owner', password }
const name = () => 't06_' + randomUUID().slice(0, 18).replaceAll('-', '')
let ownerCookie = ''
let researcherCookie = ''
let researcher = ''

function request(path: string, options: { body?: object; cookie?: string; origin?: string } = {}) {
  return auth.handle(new Request(`${origin}/api/poc-auth/${path}`, {
    method: options.body ? 'POST' : 'GET',
    headers: {
      origin: options.origin ?? origin,
      'content-type': 'application/json',
      cookie: options.cookie ?? '',
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  }))
}

async function signIn(username: string, expected = 200) {
  const response = await request('sign-in/username', { body: { username, password } })
  assert.equal(response.status, expected)
  if (expected !== 200) return ''
  assert.deepEqual(await response.json(), { ok: true })
  const cookie = response.headers.getSetCookie().find((value) => value.includes('session_token='))
  assert.ok(cookie)
  assert.match(cookie, /HttpOnly/i)
  assert.match(cookie, /Secure/i)
  assert.match(cookie, /SameSite=Lax/i)
  return cookie.split(';')[0]
}

async function issue(role = 'researcher') {
  const response = await request('invite', { cookie: ownerCookie, body: { role } })
  assert.equal(response.status, 201)
  return (await response.json()).token as string
}

before(async () => {
  await Promise.all([auth.initializeOwner(owner), auth.initializeOwner(owner)])
  ownerCookie = await signIn(owner.username)
})
after(async () => {
  await database.close()
  await rm(storageRoot, { recursive: true, force: true })
})

test('初期 owner は並行初期化と再起動で重複・上書きされない', async () => {
  const sameOwner = createPocAuth(db, { origin, secret: randomUUID() + randomUUID() })
  await sameOwner.initializeOwner({ username: name(), password: 'different password in PoC' })
  const owners = await db.select().from(user).where(eq(user.role, 'owner'))
  assert.equal(owners.length, 1)
  assert.equal(owners[0].username, owner.username)
  const [credential] = await db.select().from(account).where(eq(account.userId, owners[0].id))
  assert.ok(credential.password)
  assert.notEqual(credential.password, password)
})

test('HTTPS Cookie と招待登録が動き、同じ招待の消費は一件だけ成功する', async () => {
  const token = await issue()
  const users = [name(), name()]
  const responses = await Promise.all(users.map((username) => request('redeem', { body: { token, username, password } })))
  assert.deepEqual(responses.map(({ status }) => status).sort(), [201, 403])
  researcher = users[responses.findIndex(({ status }) => status === 201)]
  researcherCookie = await signIn(researcher.toUpperCase())
  assert.equal((await db.select().from(user).where(eq(user.username, researcher)))[0].role, 'researcher')
})

test('アカウント作成失敗時は招待が未消費に戻る', async () => {
  const token = await issue('member')
  const rejected = await request('redeem', { body: { token, username: owner.username, password } })
  assert.equal(rejected.status, 400)
  assert.equal((await request('redeem', { body: { token, username: name(), password } })).status, 201)
})

test('自由登録と異なる Origin からの変更を拒否する', async () => {
  assert.equal((await request('sign-up/email', { body: {} })).status, 404)
  assert.equal((await request('sign-in/email', { body: {} })).status, 404)
  assert.equal((await request('invite', { cookie: ownerCookie, origin: 'https://other.invalid', body: { role: 'member' } })).status, 403)
  assert.equal((await request('redeem', { body: { token: 'A'.repeat(43), username: name(), password } })).status, 403)
})

test('期限切れ・失効済みの招待を拒否する', async () => {
  const expired = await issue()
  const revoked = await issue()
  const { createHash } = await import('node:crypto')
  const digest = (token: string) => createHash('sha256').update(token).digest('hex')
  await db.update(invite).set({ expiresAt: new Date(0) }).where(eq(invite.digest, digest(expired)))
  await db.update(invite).set({ revokedAt: new Date() }).where(eq(invite.digest, digest(revoked)))
  for (const token of [expired, revoked]) {
    assert.equal((await request('redeem', { body: { token, username: name(), password } })).status, 403)
  }
})

test('直接取得と招待発行はサーバーの権限判定に従う', async () => {
  assert.equal((await request('restricted-source')).status, 401)
  const token = await issue('member')
  const member = name()
  assert.equal((await request('redeem', {
    body: { token, username: member, password, email: 'provided@example.invalid' },
  })).status, 400)
  assert.equal((await request('redeem', { body: { token, username: member, password } })).status, 201)
  const [principal] = await db.select().from(user).where(eq(user.username, member))
  assert.match(principal.email, /^[0-9a-f-]{36}@siso-den\.invalid$/)
  const memberCookie = await signIn(member)
  assert.equal((await request('restricted-source', { cookie: memberCookie })).status, 403)
  const [fixture] = await db.insert(sources).values({}).returning()
  const bytes = Buffer.from('合成原典')
  const entry = await stageOriginal(storageRoot, bytes)
  await publishOriginal(storageRoot, entry)
  await db.insert(originalFiles).values({ ...entry, sourceId: fixture.id })
  const path = 'originals/' + entry.id
  try {
    assert.equal((await request(path)).status, 401)
    assert.equal((await request(path, { cookie: memberCookie })).status, 404)
    const file = await request(path, { cookie: researcherCookie })
    assert.equal(file.status, 200)
    assert.equal(file.headers.get('cache-control'), 'private, no-store')
    assert.equal(file.headers.get('content-disposition'), 'attachment')
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes)
    await db.update(sources).set({ visibility: 'owner' }).where(eq(sources.id, fixture.id))
    assert.equal((await request(path, { cookie: researcherCookie })).status, 404)
    assert.equal((await request(path, { cookie: ownerCookie })).status, 200)
    await db.update(sources).set({ visibility: 'member' }).where(eq(sources.id, fixture.id))
    assert.equal((await request(path, { cookie: memberCookie })).status, 200)
    assert.equal((await request(path)).status, 401)
    await writeFile(originalPath(storageRoot, entry.id), Buffer.alloc(bytes.length))
    assert.equal((await request(path, { cookie: researcherCookie })).status, 503)
  } finally {
    await db.delete(originalFiles).where(eq(originalFiles.id, entry.id))
    await db.delete(sources).where(eq(sources.id, fixture.id))
  }
  await db.update(user).set({ role: 'researcher' }).where(eq(user.id, principal.id))
  assert.equal((await request('restricted-source', { cookie: memberCookie })).status, 200)
  const source = await request('restricted-source', { cookie: researcherCookie })
  assert.equal(source.status, 200)
  assert.equal(source.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await source.json(), { body: '合成史料' })
  assert.equal((await request('invite', { cookie: researcherCookie, body: { role: 'member' } })).status, 403)
})

test('個別失効と利用停止がセッション、再ログイン、登録済み Job の認可に反映される', async (t) => {
  const [principal] = await db.select().from(user).where(eq(user.username, researcher))
  assert.equal((await request('sign-out', { cookie: researcherCookie, body: {} })).status, 200)
  assert.equal((await request('restricted-source', { cookie: researcherCookie })).status, 401)
  const secondCookie = await signIn(researcher)
  const thirdCookie = await signIn(researcher)
  assert.notEqual(secondCookie, thirdCookie)
  const worker = {
    connectionString: 'postgresql://siso_poc_migrator:poc_migrator_local@127.0.0.1:55432/siso_poc',
    schema: 'graphile_worker_t06',
    noHandleSignals: true,
  }
  const queue = await makeWorkerUtils(worker)
  t.after(() => queue.release())
  const [{ id: runId }] = await db.insert(authorizationRun).values({ actorId: principal.id }).returning()
  await queue.migrate()
  assert.equal(await auth.canReadOriginal(principal.id), true)
  await queue.addJob('t06_read', { runId })
  await db.transaction(async (tx) => {
    await tx.update(user).set({ stopped: true }).where(eq(user.id, principal.id))
    await tx.delete(session).where(eq(session.userId, principal.id))
  })
  assert.equal((await request('restricted-source', { cookie: secondCookie })).status, 401)
  assert.equal((await request('restricted-source', { cookie: thirdCookie })).status, 401)
  await signIn(researcher, 403)
  assert.deepEqual(await db.select().from(session).where(and(eq(session.userId, principal.id))), [])
  const decisions: boolean[] = []
  await runOnce({ ...worker, taskList: {
      t06_read: async (payload) => {
        const run = z.strictObject({ runId: z.uuid() }).parse(payload)
        decisions.push(await auth.canStartRun(run.runId))
      },
  } })
  assert.deepEqual(decisions, [false])
  assert.equal(await auth.completeRun(runId, '禁止された結果'), false)
})

test('Worker の開始後に権限を取り消すと永続 Run を確定できない', async (t) => {
  const [principal] = await db.select().from(user).where(eq(user.username, owner.username))
  const [denied, allowed] = await db.insert(authorizationRun)
    .values([{ actorId: principal.id }, { actorId: principal.id }]).returning()
  const options = {
    connectionString: 'postgresql://siso_poc_migrator:poc_migrator_local@127.0.0.1:55432/siso_poc',
    schema: 'graphile_worker_t06',
    noHandleSignals: true,
  }
  const queue = await makeWorkerUtils(options)
  t.after(() => queue.release())
  await queue.migrate()
  const outcomes: boolean[] = []
  await queue.addJob('t06_finalize', { runId: denied.id })
  await runOnce({ ...options, taskList: {
    t06_finalize: async (payload) => {
      const { runId } = z.strictObject({ runId: z.uuid() }).parse(payload)
      assert.equal(await auth.canStartRun(runId), true)
      await db.update(user).set({ role: 'member' }).where(eq(user.id, principal.id))
      try {
        outcomes.push(await auth.completeRun(runId, '禁止された結果'))
      } finally {
        await db.update(user).set({ role: 'owner' }).where(eq(user.id, principal.id))
      }
    },
  } })
  assert.deepEqual(outcomes, [false])
  const [unchanged] = await db.select().from(authorizationRun).where(eq(authorizationRun.id, denied.id))
  assert.equal(unchanged.result, null)
  assert.equal(await auth.completeRun(allowed.id, '許可された結果'), true)
  assert.equal(await auth.completeRun(allowed.id, '二重確定'), false)
})
