import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { runOnce } from 'graphile-worker'
import { z } from 'zod'
import { openPocDatabase } from '../../src/db/poc-connection.ts'
import { revisionMetadata, revisions, sources } from '../db/schema.ts'

const address = '127.0.0.1:55432/siso_poc'
const workerUrl = `postgresql://siso_poc_migrator:poc_migrator_local@${address}`
const app = openPocDatabase(`postgresql://siso_poc_app:poc_app_local@${address}`)
const observer = openPocDatabase(workerUrl)
const taskName = 'siso_poc_revision'
const payloadSchema = z.strictObject({ sourceId: z.number().int().positive(), version: z.number().int().positive() })
const metadata = revisionMetadata.parse({ language: 'ja' })

type Transaction = Parameters<Parameters<typeof app.db.transaction>[0]>[0]
type Payload = z.infer<typeof payloadSchema>

after(async () => {
  await Promise.all([app.close(), observer.close()])
})

function postgresCode(code: string) {
  return (error: unknown) => error instanceof Error
    && typeof error.cause === 'object'
    && error.cause !== null
    && 'code' in error.cause
    && error.cause.code === code
}

function createSource() {
  return app.db.transaction(async (tx) => {
    const [source] = await tx.insert(sources).values({}).returning()
    await tx.insert(revisions).values({ sourceId: source.id, version: 1, body: '初版', metadata })
    return { sourceId: source.id, version: 2 }
  })
}

async function saveRevision(tx: Transaction, { sourceId, version }: Payload) {
  const [updated] = await tx.update(sources).set({ currentVersion: version })
    .where(and(eq(sources.id, sourceId), eq(sources.currentVersion, version - 1))).returning()
  if (!updated) return false
  await tx.insert(revisions).values({ sourceId, version, body: '校訂版', metadata })
  return true
}

async function registerJob(tx: Transaction, { sourceId, version }: Payload) {
  const { rows: [row] } = await tx.execute<{ id: string | null }>(
    sql`select siso_poc.register_revision_job(${sourceId}, ${version}) as id`,
  )
  assert.ok(row.id, '保存した版の Job を登録できなかった')
  return row.id
}

async function readState({ sourceId, version }: Payload) {
  const [source] = await observer.db.select().from(sources).where(eq(sources.id, sourceId))
  const history = await observer.db.select({ version: revisions.version, body: revisions.body }).from(revisions)
    .where(eq(revisions.sourceId, sourceId)).orderBy(revisions.version)
  const { rows: jobs } = await observer.db.execute<{ id: string }>(
    sql`select id from graphile_worker.jobs where key = ${`${taskName}:${sourceId}:${version}`}`,
  )
  return { currentVersion: source.currentVersion, history, jobIds: jobs.map(({ id }) => id) }
}

async function runPendingJobs() {
  const executed: Payload[] = []
  await runOnce({
    connectionString: workerUrl,
    concurrency: 1,
    noHandleSignals: true,
    taskList: {
      [taskName]: async (rawPayload) => {
        const payload = payloadSchema.parse(rawPayload)
        executed.push(payload)
        const { currentVersion, history } = await readState(payload)
        assert.equal(currentVersion, payload.version)
        assert.ok(history.some(({ version }) => version === payload.version))
      },
    },
  })
  return executed
}

const originalState = { currentVersion: 1, history: [{ version: 1, body: '初版' }], jobIds: [] }

test('コミット前は別接続から両方が見えず、コミット後に Worker が新しい版を処理する', async () => {
  assert.deepEqual(await runPendingJobs(), [])
  const payload = await createSource()
  const jobId = await app.db.transaction(async (tx) => {
    assert.equal(await saveRevision(tx, payload), true)
    const id = await registerJob(tx, payload)
    assert.deepEqual(await readState(payload), originalState)
    assert.deepEqual(await runPendingJobs(), [])
    return id
  })

  assert.deepEqual(await readState(payload), {
    currentVersion: 2,
    history: [{ version: 1, body: '初版' }, { version: 2, body: '校訂版' }],
    jobIds: [jobId],
  })
  assert.deepEqual(await runPendingJobs(), [payload])
  assert.deepEqual((await readState(payload)).jobIds, [])
})

test('登録成功後に明示的にロールバックすると新しい版も Job も残らない', async () => {
  const payload = await createSource()
  await assert.rejects(app.db.transaction(async (tx) => {
    assert.equal(await saveRevision(tx, payload), true)
    await registerJob(tx, payload)
    tx.rollback()
  }), /Rollback/)
  assert.deepEqual(await readState(payload), originalState)
  assert.deepEqual(await runPendingJobs(), [])
})

test('add_job がエラーを返すと先行したDB更新も取り消される', async () => {
  const payload = await createSource()
  await assert.rejects(observer.db.transaction(async (tx) => {
    assert.equal(await saveRevision(tx, payload), true)
    await tx.execute(sql`select graphile_worker.add_job(
      ${taskName},
      job_key := ${`${taskName}:${payload.sourceId}:${payload.version}`},
      job_key_mode := 'invalid'
    )`)
  }), postgresCode('GWBKM'))
  assert.deepEqual(await readState(payload), originalState)
})

test('Job 登録後に業務データの保存が失敗すると、先行した更新と Job が消える', async () => {
  const payload = await createSource()
  await assert.rejects(app.db.transaction(async (tx) => {
    assert.equal(await saveRevision(tx, payload), true)
    await registerJob(tx, payload)
    await tx.insert(revisions).values({ ...payload, body: '版番号の重複', metadata })
  }), postgresCode('23505'))
  assert.deepEqual(await readState(payload), originalState)
})

test('同じ版からの並行更新では一方の版と Job だけが確定する', async () => {
  const payload = await createSource()
  const update = () => app.db.transaction(async (tx) => {
    if (!await saveRevision(tx, payload)) return null
    return registerJob(tx, payload)
  })
  const outcomes = await Promise.all([update(), update()])
  const jobIds = outcomes.filter((id) => id !== null)
  assert.equal(jobIds.length, 1)
  const state = await readState(payload)
  assert.equal(state.currentVersion, payload.version)
  assert.equal(state.history.length, 2)
  assert.deepEqual(state.jobIds, jobIds)
  assert.deepEqual(await runPendingJobs(), [payload])
  assert.deepEqual((await readState(payload)).jobIds, [])
})

test('アプリ用ロールは add_job を直接実行できず、未保存の版も登録できない', async () => {
  const payload = await createSource()
  await assert.rejects(
    app.db.execute(sql`select graphile_worker.add_job(${taskName})`),
    postgresCode('42501'),
  )
  const { rows } = await app.db.execute(
    sql`select siso_poc.register_revision_job(${payload.sourceId}, ${payload.version}) as id`,
  )
  assert.deepEqual(rows, [{ id: null }])
  assert.deepEqual(await readState(payload), originalState)
})
