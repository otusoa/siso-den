import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { and, eq, sql } from 'drizzle-orm'
import { openPocDatabase } from '../../src/db/poc-connection.ts'
import { citations, revisionMetadata, revisions, sources } from './schema.ts'

const baseUrl = '127.0.0.1:55432/siso_poc'
const app = openPocDatabase(`postgresql://siso_poc_app:poc_app_local@${baseUrl}`)
const migrator = openPocDatabase(`postgresql://siso_poc_migrator:poc_migrator_local@${baseUrl}`)
const metadata = revisionMetadata.parse({ language: 'ja' })

after(async () => {
  await Promise.all([app.close(), migrator.close()])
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
    return source.id
  })
}

test('複合外部キーで別史料の版への引用と参照済み版の削除を拒否する', async () => {
  const sourceId = await createSource()
  const otherSourceId = await createSource()
  await app.db.insert(revisions).values({ sourceId: otherSourceId, version: 2, body: '別史料の新版', metadata })

  await assert.rejects(app.db.insert(citations).values({ sourceId, version: 2 }), postgresCode('23503'))
  const [citation] = await app.db.insert(citations).values({ sourceId, version: 1 }).returning()
  assert.equal(citation.version, 1)
  await assert.rejects(
    migrator.db.delete(revisions).where(and(eq(revisions.sourceId, sourceId), eq(revisions.version, 1))),
    postgresCode('23503'),
  )
})

test('同じ版を起点とした同時校訂は一件だけ確定する', async () => {
  const sourceId = await createSource()
  const save = (body: string) => app.db.transaction(async (tx) => {
    const [updated] = await tx.update(sources).set({ currentVersion: 2 })
      .where(and(eq(sources.id, sourceId), eq(sources.currentVersion, 1))).returning()
    if (!updated) return false
    await tx.insert(revisions).values({ sourceId, version: 2, body, metadata })
    return true
  })

  const outcomes = await Promise.all([save('校訂A'), save('校訂B')])
  assert.equal(outcomes.filter(Boolean).length, 1)
  const history = await app.db.select().from(revisions).where(eq(revisions.sourceId, sourceId))
    .orderBy(revisions.version)
  assert.deepEqual(history.map(({ body }) => body), ['初版', outcomes[0] ? '校訂A' : '校訂B'])

  const result = await app.db.execute(sql<{ version: number }>`
    WITH RECURSIVE history(version) AS (
      SELECT current_version FROM siso_poc.sources WHERE id = ${sourceId}
      UNION ALL
      SELECT r.version FROM siso_poc.revisions r JOIN history h ON r.version = h.version - 1
      WHERE r.source_id = ${sourceId}
    ) SELECT version FROM history ORDER BY version
  `)
  assert.deepEqual(result.rows, [{ version: 1 }, { version: 2 }])
})

test('新版の保存に失敗すると先行して更新した現在版も戻る', async () => {
  const sourceId = await createSource()
  await assert.rejects(app.db.transaction(async (tx) => {
    await tx.update(sources).set({ currentVersion: 2 }).where(eq(sources.id, sourceId))
    await tx.insert(revisions).values({ sourceId, version: 1, body: '版番号の重複', metadata })
  }), postgresCode('23505'))
  const [source] = await app.db.select().from(sources).where(eq(sources.id, sourceId))
  assert.equal(source.currentVersion, 1)
})

test('通常実行ロールは旧版の更新とテーブル定義の変更を拒否される', async () => {
  const sourceId = await createSource()
  await assert.rejects(
    app.db.update(revisions).set({ body: '上書き' }).where(eq(revisions.sourceId, sourceId)),
    postgresCode('42501'),
  )
  await assert.rejects(
    app.db.execute(sql`ALTER TABLE siso_poc.revisions ADD COLUMN poc_extra text`),
    postgresCode('42501'),
  )
})

test('JSONB のメタデータを読み戻して実行時に検証する', async () => {
  const sourceId = await createSource()
  const [stored] = await app.db.select({ metadata: revisions.metadata }).from(revisions)
    .where(eq(revisions.sourceId, sourceId))
  assert.deepEqual(revisionMetadata.parse(stored.metadata), metadata)
  assert.equal(revisionMetadata.safeParse({ language: 123 }).success, false)
})
