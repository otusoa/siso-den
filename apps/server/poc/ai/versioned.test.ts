import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { test } from 'node:test'
import { openPocDatabase } from '../../src/db/poc-connection.ts'
import { createBudget, createPipeline, executeRun, startRun } from './pipeline.ts'
import type { MockCallResult, MockProvider } from './pipeline.ts'
import { aiArtifact, aiAttempt, aiBudget, aiRun } from './schema.ts'

const connectionString = 'postgresql://siso_poc_migrator:poc_migrator_local@127.0.0.1:55432/siso_poc'
const database = openPocDatabase(connectionString)

function provider(id: string, costCents: number, behavior: () => Promise<MockCallResult>, calls?: { count: number }): MockProvider {
  return { id, costCents, call: async () => { if (calls) calls.count += 1; return await behavior() } }
}

test('入力版を固定して成果を版別に追記し、再生成でも旧成果を上書きしない', async () => {
  const options = createPipeline(database.db, { approved: [], maySend: () => true })
  const ok = (body: string) => provider('primary', 50, async () => ({ usageUnits: 5, result: body }))
  const budgetId = await createBudget(options, 'versioned', 500)
  const runA = await startRun(options, '入力v1', budgetId, 1)
  const runB = await startRun(options, '入力v2', budgetId, 2)
  assert.equal((await executeRun({ ...options, approved: [ok('成果A')] }, runA)).status, 'completed')
  assert.equal((await executeRun({ ...options, approved: [ok('成果B')] }, runB)).status, 'completed')
  // 同じ入力版v1の明示再生成。旧成果は残り、seq が進む。
  const runC = await startRun(options, '入力v1再生成', budgetId, 1)
  assert.equal((await executeRun({ ...options, approved: [ok('成果A2')] }, runC)).status, 'completed')
  const { rows } = await database.db.execute(
    sql`select input_version, seq, body from ${aiArtifact} where run_id in (${runA}, ${runB}, ${runC}) order by input_version, seq`,
  )
  // 版別の帰属と本文。seq は版ごとの全Run通番なので絶対値ではなく順序を検証する。
  assert.deepEqual(rows.map((r) => ({ version: r.input_version, body: r.body })), [
    { version: 1, body: '成果A' },
    { version: 1, body: '成果A2' },
    { version: 2, body: '成果B' },
  ])
  const v1 = rows.filter((r) => r.input_version === 1).map((r) => r.seq)
  assert.ok(v1[0]! < v1[1]!)
  // 過去実行分も含め、版1の成果は一度も削除・上書きされていない（通番=行数）。
  const { rows: kept } = await database.db.execute(
    sql`select count(*)::int as count, max(seq)::int as max_seq from ${aiArtifact} where input_version = 1`,
  )
  assert.equal(kept[0].count, kept[0].max_seq)
})

test('外部結果不明は照合を優先し、判明まで代替候補にも再送信しない', async () => {
  const options = createPipeline(database.db, { approved: [], maySend: () => true })
  const primaryCalls = { count: 0 }
  let reconciled: 'succeeded' | 'lost' = 'succeeded'
  const primary = {
    id: 'primary', costCents: 100,
    call: async () => { primaryCalls.count += 1; return { unknown: true } as const },
    reconcile: async () => reconciled,
  }
  const secondaryCalls = { count: 0 }
  const secondary = provider('secondary', 70, async () => ({ usageUnits: 12, result: '代替' }), secondaryCalls)
  const budgetId = await createBudget(options, 'unknown', 300)
  const runId = await startRun(options, '入力', budgetId)
  const approved = [primary, secondary]
  const first = await executeRun({ ...options, approved }, runId)
  assert.equal(first.status, 'held')
  assert.equal(first.attempts.at(-1)?.outcome, 'unknown')
  assert.equal(secondaryCalls.count, 0)
  // 予算は未精算のまま予約として保持する（費用不明の保持）
  const { rows: held } = await database.db.execute(
    sql`select reserved_cents, used_cents from ${aiBudget} where id = ${budgetId}`,
  )
  assert.deepEqual(held[0], { reserved_cents: 100, used_cents: 0 })
  // 照合で成功と判明したら、再送信せず記録だけ確定する。
  const second = await executeRun({ ...options, approved }, runId)
  assert.equal(second.status, 'completed')
  assert.equal(primaryCalls.count, 1)
  assert.equal(secondaryCalls.count, 0)
  assert.equal(second.attempts.at(-1)?.outcome, 'reconciled_succeeded')
  const { rows: done } = await database.db.execute(
    sql`select reserved_cents, used_cents from ${aiBudget} where id = ${budgetId}`,
  )
  assert.deepEqual(done[0], { reserved_cents: 0, used_cents: 100 })
})

test('照合でlostと判明した場合は失敗扱いにし、次の承認済み候補で確定する', async () => {
  const options = createPipeline(database.db, { approved: [], maySend: () => true })
  const primary = {
    id: 'primary', costCents: 100,
    call: async () => ({ unknown: true } as const),
    reconcile: async () => 'lost' as const,
  }
  const secondary = provider('secondary', 70, async () => ({ usageUnits: 12, result: '代替成果' }))
  const budgetId = await createBudget(options, 'lost', 300)
  const runId = await startRun(options, '入力', budgetId)
  const approved = [primary, secondary]
  assert.equal((await executeRun({ ...options, approved }, runId)).status, 'held')
  const second = await executeRun({ ...options, approved }, runId)
  assert.equal(second.status, 'completed')
  assert.deepEqual(second.attempts.map((a) => a.outcome), ['unknown', 'reconciled_lost', 'sent'])
  // 予約は返却され、使用は代替分のみ。
  const { rows } = await database.db.execute(
    sql`select reserved_cents, used_cents from ${aiBudget} where id = ${budgetId}`,
  )
  assert.deepEqual(rows[0], { reserved_cents: 0, used_cents: 70 })
})

test('DB確定に失敗しても送信済みの記録が残り、再開時は再送信も再精算もしない', async () => {
  const options = createPipeline(database.db, { approved: [], maySend: () => true })
  let failCompletion = true
  const calls = { count: 0 }
  const primary = provider('primary', 100, async () => ({ usageUnits: 10, result: '確定前成果' }), calls)
  const budgetId = await createBudget(options, 'persist-failure', 300)
  const runId = await startRun(options, '入力', budgetId)
  const pipeline = { ...options, approved: [primary], failRunCompletion: () => failCompletion }
  await assert.rejects(executeRun(pipeline, runId), /DB確定失敗/)
  // 送信・精算・成果の追記は済み、Run だけ未確定。
  const { rows: pending } = await database.db.execute(
    sql`select status, result from ${aiRun} where id = ${runId}`,
  )
  assert.deepEqual(pending[0], { status: 'pending', result: null })
  const { rows: spent } = await database.db.execute(
    sql`select reserved_cents, used_cents from ${aiBudget} where id = ${budgetId}`,
  )
  assert.deepEqual(spent[0], { reserved_cents: 0, used_cents: 100 })
  const { rows: sentAttempts } = await database.db.execute(
    sql`select outcome, result from ${aiAttempt} where run_id = ${runId}`,
  )
  assert.deepEqual(sentAttempts, [{ outcome: 'sent', result: '確定前成果' }])
  // 再開。Provider は呼ばず、記録済みの成果で確定する。
  failCompletion = false
  const resumed = await executeRun(pipeline, runId)
  assert.equal(resumed.status, 'completed')
  assert.equal(calls.count, 1)
  const { rows: after } = await database.db.execute(
    sql`select reserved_cents, used_cents from ${aiBudget} where id = ${budgetId}`,
  )
  assert.deepEqual(after[0], { reserved_cents: 0, used_cents: 100 })
})

test.after(async () => {
  await database.close()
})
