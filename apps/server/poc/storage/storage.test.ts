import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cp, mkdtemp, readFile, unlink, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import { eq } from 'drizzle-orm'
import { openPocDatabase } from '../../src/db/poc-connection.ts'
import { originalFiles, revisionMetadata, revisions, sources } from '../db/schema.ts'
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

function postgresTool(args: string[], input?: Buffer) {
  return execFileSync('docker', ['compose', '-f', 'compose.poc.yaml', 'exec', '-T', 'postgres', ...args], {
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

  // 外部の書き込みがない PoC で、DBと確定ファイルを同じ検証セットとして退避する。
  await cp(join(root, 'live', 'originals'), join(backup, 'originals'), { recursive: true })
  const archive = postgresTool(['pg_dump', '-U', 'siso_poc_admin', '-Fc', 'siso_poc'])
  await writeFile(join(backup, 'db.dump'), archive)
  await unlink(originalPath(join(root, 'live'), entry.id))

  postgresTool(['createdb', '-U', 'siso_poc_admin', '-T', 'template0', restoreDb])
  const owner = openPocDatabase(`postgresql://siso_poc_migrator:poc_migrator_local@${dbAddress}/${restoreDb}`)
  const reader = openPocDatabase(`postgresql://siso_poc_app:poc_app_local@${dbAddress}/${restoreDb}`)
  t.after(async () => {
    await Promise.all([owner.close(), reader.close()])
    postgresTool(['dropdb', '-U', 'siso_poc_admin', restoreDb])
  })
  postgresTool(['pg_restore', '-U', 'siso_poc_admin', '--single-transaction', '-d', restoreDb], await readFile(join(backup, 'db.dump')))
  await cp(join(backup, 'originals'), join(restored, 'originals'), { recursive: true })
  const rows = await reader.db.select().from(originalFiles).where(eq(originalFiles.sourceId, sourceId))
  const [revision] = await owner.db.select().from(revisions).where(eq(revisions.sourceId, sourceId))
  assert.deepEqual(rows, [{ ...entry, sourceId }])
  assert.equal(revision.body, '合成翻刻')
  assert.equal(revision.version, 1)
  assert.deepEqual(await inspectOriginals(restored, rows), clean)
  assert.deepEqual(await readFile(originalPath(restored, entry.id)), original)
  await assert.rejects(reader.db.delete(originalFiles).where(eq(originalFiles.id, entry.id)), postgresCode('42501'))
})
