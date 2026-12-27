import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cp, mkdtemp, readFile, unlink, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { makeWorkerUtils, run, runOnce } from 'graphile-worker'
import { z } from 'zod'
import { openPocDatabase } from '../../src/db/poc-connection.ts'
import { originalFiles, recoveryRuns, revisionMetadata, revisions, sources } from '../db/schema.ts'
import { inspectOriginals, originalPath, publishOriginal, stageOriginal, stagingPath } from './originals.ts'

const dbAddress = '127.0.0.1:55432'
const db = openPocDatabase(`postgresql://siso_poc_migrator:poc_migrator_local@${dbAddress}/siso_poc`)
const original = Buffer.from('思想往来の合成史料')
const clean = { staged: [], orphaned: [], missing: [], corrupt: [] }
after(() => db.close())

function postgresCode(code: string) {
  return (error: unknown) => error instanceof Error
    && typeof error.cause === 'object'
    && error.cause !== null
    && 'code' in error.cause
    && error.cause.code === code
}

async function tempDirectory(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'siso-t05-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

async function createSource(t: TestContext) {
  const row = await db.db.transaction(async (tx) => {
    const [source] = await tx.insert(sources).values({}).returning()
    await tx.insert(revisions).values({
      sourceId: source.id, version: 1, body: '合成翻刻', metadata: revisionMetadata.parse({ language: 'ja' }),
    })
    return source
  })
  t.after(async () => {
    await db.db.transaction(async (tx) => {
      await tx.delete(originalFiles).where(eq(originalFiles.sourceId, row.id))
      await tx.delete(revisions).where(eq(revisions.sourceId, row.id))
      await tx.delete(sources).where(eq(sources.id, row.id))
    })
  })
  return row.id
}

async function storeOriginal(root: string, sourceId: number) {
  const entry = await stageOriginal(root, original)
  await publishOriginal(root, entry)
  await db.db.insert(originalFiles).values({ ...entry, sourceId })
  return entry
}

test('保存途中で中断した一時ファイルを検出し、破損したまま確定しない', async (t) => {
  const root = await tempDirectory(t)
  const entry = await stageOriginal(root, original)
  assert.deepEqual(await inspectOriginals(root, []), { ...clean, staged: [entry.id] })
  await writeFile(stagingPath(root, entry.id), original.subarray(0, 3))
  await assert.rejects(publishOriginal(root, entry), /整合性エラー/)
  await assert.rejects(readFile(originalPath(root, entry.id)), { code: 'ENOENT' })
})

test('確定済みの原典は同名のファイルで置き換えられない', async (t) => {
  const root = await tempDirectory(t)
  const entry = await stageOriginal(root, original)
  await publishOriginal(root, entry)
  const replacement = await stageOriginal(root, Buffer.from('別の合成史料'))
  await writeFile(stagingPath(root, entry.id), await readFile(stagingPath(root, replacement.id)), { flag: 'wx' })
  await assert.rejects(publishOriginal(root, { ...replacement, id: entry.id }), { code: 'EEXIST' })
  assert.deepEqual(await readFile(originalPath(root, entry.id)), original)
})

test('DB 保存エラーで残る孤立ファイルを検出し、照合後に参照を復旧できる', async (t) => {
  const root = await tempDirectory(t)
  const sourceId = await createSource(t)
  const entry = await stageOriginal(root, original)
  await publishOriginal(root, entry)
  await assert.rejects(db.db.insert(originalFiles).values({ ...entry, sourceId: -1 }), postgresCode('23503'))
  assert.deepEqual(await db.db.select().from(originalFiles).where(eq(originalFiles.id, entry.id)), [])
  assert.deepEqual(await inspectOriginals(root, []), { ...clean, orphaned: [entry.id] })
  assert.deepEqual(await inspectOriginals(root, [entry]), clean)
  await db.db.insert(originalFiles).values({ ...entry, sourceId })
  const rows = await db.db.select().from(originalFiles).where(eq(originalFiles.sourceId, sourceId))
  assert.deepEqual(await inspectOriginals(root, rows), clean)
})

test('DB参照先の欠損と、同じサイズのファイルの破損を区別する', async (t) => {
  const root = await tempDirectory(t)
  const sourceId = await createSource(t)
  const lost = await storeOriginal(root, sourceId)
  const damaged = await storeOriginal(root, sourceId)
  await unlink(originalPath(root, lost.id))
  await writeFile(originalPath(root, damaged.id), Buffer.alloc(damaged.size))
  const rows = await db.db.select().from(originalFiles).where(eq(originalFiles.sourceId, sourceId))
  assert.deepEqual(await inspectOriginals(root, rows), { ...clean, missing: [lost.id], corrupt: [damaged.id] })
})

function postgresTool(args: string[], input?: Buffer, service = 'postgres') {
  return execFileSync('docker', ['compose', '-f', 'compose.poc.yaml', 'exec', '-T', service, ...args], {
    input, timeout: 20000,
  })
}

test('pg_dump と原典ファイルから空のDBと保存先を復元する', async (t) => {
  const root = await tempDirectory(t)
  const sourceId = await createSource(t)
  const entry = await storeOriginal(join(root, 'live'), sourceId)
  const backup = join(root, 'backup')
  const restored = join(root, 'restored')
  const restoreDb = `siso_restore_${randomUUID().replaceAll('-', '')}`
  const separate = process.env.SISO_POC_RESTORE_SEPARATE === '1'
  const target = separate ? 'postgres-restore' : 'postgres'
  const targetAddress = separate ? '127.0.0.1:55433' : dbAddress
  const graphileSchema = 'graphile_worker_t04_backup'
  const queue = await makeWorkerUtils({
    connectionString: `postgresql://siso_poc_migrator:poc_migrator_local@${dbAddress}/siso_poc`,
    schema: graphileSchema,
  })
  let pendingJobId: string | undefined
  t.after(async () => {
    try {
      if (pendingJobId) await queue.completeJobs([pendingJobId])
    } finally {
      await queue.release()
    }
  })
  await queue.migrate()
  const [pending] = await db.db.insert(recoveryRuns).values({}).returning()
  const taskName = 'resume_' + pending.id.replaceAll('-', '')
  t.after(() => db.db.delete(recoveryRuns).where(eq(recoveryRuns.id, pending.id)))
  const pendingJob = await queue.addJob(taskName, { runId: pending.id })
  pendingJobId = pendingJob.id

  // 外部の書き込みがない PoC で、DBと確定ファイルを同じ検証セットとして退避する。
  await cp(join(root, 'live', 'originals'), join(backup, 'originals'), { recursive: true })
  let markLocked!: (workerId: string) => void
  const locked = new Promise<string>((resolve) => { markLocked = resolve })
  let releaseTask!: () => void
  const finishTask = new Promise<void>((resolve) => { releaseTask = resolve })
  const sourceWorker = await run({
    connectionString: `postgresql://siso_poc_migrator:poc_migrator_local@${dbAddress}/siso_poc`,
    schema: graphileSchema,
    noHandleSignals: true,
    preset: { worker: { completeJobBatchDelay: 0 } },
    taskList: { [taskName]: async (_payload, { job }) => {
      assert.ok(job.locked_by)
      markLocked(job.locked_by)
      await finishTask
    } },
  })
  let workerId: string
  let archive: Buffer
  try {
    const signal = AbortSignal.timeout(5000)
    workerId = await Promise.race([locked, new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })])
    archive = postgresTool(['pg_dump', '-U', 'siso_poc_admin', '-Fc', 'siso_poc'])
  } finally {
    const stopped = sourceWorker.stop()
    releaseTask()
    await stopped
  }
  await writeFile(join(backup, 'db.dump'), archive)
  await unlink(originalPath(join(root, 'live'), entry.id))

  postgresTool(['createdb', '-U', 'siso_poc_admin', '-T', 'template0', restoreDb], undefined, target)
  const owner = openPocDatabase(`postgresql://siso_poc_migrator:poc_migrator_local@${targetAddress}/${restoreDb}`)
  const reader = openPocDatabase(`postgresql://siso_poc_app:poc_app_local@${targetAddress}/${restoreDb}`)
  t.after(async () => {
    await Promise.all([owner.close(), reader.close()])
    postgresTool(['dropdb', '-U', 'siso_poc_admin', restoreDb], undefined, target)
  })
  postgresTool(['pg_restore', '-U', 'siso_poc_admin', '--single-transaction', '-d', restoreDb], await readFile(join(backup, 'db.dump')), target)
  await cp(join(backup, 'originals'), join(restored, 'originals'), { recursive: true })
  const rows = await reader.db.select().from(originalFiles).where(eq(originalFiles.sourceId, sourceId))
  const [revision] = await owner.db.select().from(revisions).where(eq(revisions.sourceId, sourceId))
  assert.deepEqual(rows, [{ ...entry, sourceId }])
  assert.equal(revision.body, '合成翻刻')
  assert.equal(revision.version, 1)
  assert.deepEqual(await inspectOriginals(restored, rows), clean)
  assert.deepEqual(await readFile(originalPath(restored, entry.id)), original)
  await assert.rejects(reader.db.delete(originalFiles).where(eq(originalFiles.id, entry.id)), postgresCode('42501'))
  const [before] = await owner.db.select().from(recoveryRuns).where(eq(recoveryRuns.id, pending.id))
  assert.deepEqual(before, pending)
  const { rows: restoredJobs } = await owner.db.execute(
    sql`select locked_by from graphile_worker_t04_backup.jobs where id = ${pendingJob.id}`,
  )
  assert.deepEqual(restoredJobs, [{ locked_by: workerId }])
  const restoreQueue = await makeWorkerUtils({
    connectionString: `postgresql://siso_poc_migrator:poc_migrator_local@${targetAddress}/${restoreDb}`,
    schema: graphileSchema,
  })
  try {
    // 元の Worker の終了を確認してから、復元先に残ったロックだけを解除する。
    await restoreQueue.forceUnlockWorkers([workerId])
  } finally {
    await restoreQueue.release()
  }
  await runOnce({
    connectionString: `postgresql://siso_poc_migrator:poc_migrator_local@${targetAddress}/${restoreDb}`,
    schema: graphileSchema,
    noHandleSignals: true,
    taskList: { [taskName]: async (payload) => {
      const { runId } = z.strictObject({ runId: z.uuid() }).parse(payload)
      assert.equal(runId, pending.id)
      await owner.db.update(recoveryRuns).set({ attempt: 1, result: '復元後に確定' })
        .where(eq(recoveryRuns.id, runId))
    } },
  })
  const [afterRestore] = await owner.db.select().from(recoveryRuns).where(eq(recoveryRuns.id, pending.id))
  assert.deepEqual(afterRestore, { id: pending.id, attempt: 1, result: '復元後に確定' })
})
