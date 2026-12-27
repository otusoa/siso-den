import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import { test } from 'node:test'
import { openPocDatabase } from '../../src/db/poc-connection.ts'
import { createBudget, createPipeline, executeRun, startRun } from './pipeline.ts'
import type { MockProvider } from './pipeline.ts'
import { aiAttempt, aiBudget } from './schema.ts'

const connectionString = 'postgresql://siso_poc_migrator:poc_migrator_local@127.0.0.1:55432/siso_poc'
const database = openPocDatabase(connectionString)

function provider(id: string, costCents: number, behavior: () => Promise<{ usageUnits: number; result: string }>, calls?: { count: number }): MockProvider {
  return { id, costCents, call: async () => { if (calls) calls.count += 1; return behavior() } }
}

test('一時障害時に承認済み代替へ切替し、試行別の来歴を保存する', async () => {
  const options = createPipeline(database.db, { approved: [], maySend: () => true })
  const primary = provider('primary', 100, async () => { throw new Error('一時障害') })
  const secondary = provider('secondary', 70, async () => ({ usageUnits: 12, result: '代替成果' }))
  const budgetId = await createBudget(options, 'fallback', 200)
  const runId = await startRun(options, '入力文', budgetId)
  const executed = await executeRun({ ...options, approved: [primary, secondary] }, runId)
  assert.equal(executed.status, 'completed')
  assert.deepEqual(executed.attempts, [
    { seq: 1, provider: 'primary', outcome: 'failed', usageUnits: 0, costCents: 0 },
    { seq: 2, provider: 'secondary', outcome: 'sent', usageUnits: 12, costCents: 70 },
  ])
  const { rows } = await database.db.execute(
    // 試行別来歴（AI-G）: Run ごとに順序・Provider・結果・使用量・費用が残る
    sql`select provider, outcome, usage_units, cost_cents from ${aiAttempt} where run_id = ${runId} order by seq`,
  )
  assert.equal(rows.length, 2)
})

test('未承認の候補は障害時でも呼ばず、Run を保留にする', async () => {
  const options = createPipeline(database.db, { approved: [], maySend: () => true })
  const unapprovedCalls = { count: 0 }
  const unapproved = provider('unapproved', 1, async () => ({ usageUnits: 1, result: '未承認' }), unapprovedCalls)
  const primary = provider('primary', 100, async () => { throw new Error('一時障害') })
  const budgetId = await createBudget(options, 'unapproved-guard', 500)
  const runId = await startRun(options, '入力文', budgetId)
  const executed = await executeRun({ ...options, approved: [primary] }, runId)
  assert.equal(executed.status, 'held')
  assert.equal(unapprovedCalls.count, 0)
  assert.deepEqual(executed.attempts.map((a) => a.provider), ['primary'])
})

test('再試行の送信直前に送信条件を再評価し、拒否時は予約を返却して保留する', async () => {
  const options = createPipeline(database.db, { approved: [], maySend: () => true })
  let allowed = true
  const primary = provider('primary', 100, async () => { allowed = false; throw new Error('一時障害') })
  const secondary = provider('secondary', 70, async () => ({ usageUnits: 12, result: '代替成果' }))
  const secondaryCalls = { count: 0 }
  secondary.call = async () => { secondaryCalls.count += 1; return { usageUnits: 12, result: '代替成果' } }
  const budgetId = await createBudget(options, 'repermission', 200)
  const runId = await startRun(options, '入力文', budgetId)
  const executed = await executeRun(
    { ...options, approved: [primary, secondary], maySend: () => allowed },
    runId,
  )
  assert.equal(executed.status, 'held')
  assert.equal(secondaryCalls.count, 0)
  assert.deepEqual(executed.attempts.map((a) => a.outcome), ['failed', 'rejected_permission'])
  // 予約は返却済みで、使用は発生していない
  const { rows } = await database.db.execute(
    sql`select reserved_cents, used_cents from ${aiBudget} where id = ${budgetId}`,
  )
  assert.deepEqual(rows[0], { reserved_cents: 0, used_cents: 0 })
})

test('予算を再判定して足りなければ送信せず、並行 Run では一件だけ予約できる', async () => {
  const options = createPipeline(database.db, { approved: [], maySend: () => true })
  const primary = provider('primary', 100, async () => ({ usageUnits: 10, result: '成果' }))
  const budgetId = await createBudget(options, 'atomic-budget', 150)
  const runA = await startRun(options, '入力A', budgetId)
  const runB = await startRun(options, '入力B', budgetId)
  const [resultA, resultB] = await Promise.all([
    executeRun({ ...options, approved: [primary] }, runA),
    executeRun({ ...options, approved: [primary] }, runB),
  ])
  const statuses = [resultA.status, resultB.status].sort()
  assert.deepEqual(statuses, ['completed', 'held'])
  const { rows } = await database.db.execute(
    sql`select reserved_cents, used_cents from ${aiBudget} where id = ${budgetId}`,
  )
  assert.deepEqual(rows[0], { reserved_cents: 0, used_cents: 100 })
  const { rows: rejected } = await database.db.execute(
    sql`select outcome from ${aiAttempt} where outcome = 'rejected_budget' and run_id in (${runA}, ${runB})`,
  )
  assert.equal(rejected.length, 1)
})

test.after(async () => {
  await database.close()
})
