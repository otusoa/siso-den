import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { makeWorkerUtils, run } from 'graphile-worker'
import { sql } from 'drizzle-orm'
import { openPocDatabase } from '../../src/db/poc-connection.ts'

const connectionString = process.env.SISO_POC_SIGTERM_DB_URL
assert.ok(connectionString && process.platform === 'linux')
const options = { connectionString, schema: 'graphile_worker_t04_signal' }
const database = openPocDatabase(connectionString)
const queue = await makeWorkerUtils(options)
try {
  await queue.migrate()
  const job = await queue.addJob('t04_signal', {})
  let finished = false
  const runner = await run({
    ...options,
    concurrency: 1,
    preset: { worker: { completeJobBatchDelay: 0 } },
    taskList: { t04_signal: async () => {
      process.kill(process.pid, 'SIGTERM')
      await delay(200)
      finished = true
    } },
  })
  await runner.promise
  assert.equal(finished, true)
  const { rows } = await database.db.execute(
    sql`select id from graphile_worker_t04_signal.jobs where id = ${job.id}`,
  )
  assert.deepEqual(rows, [])
  console.log('Linux SIGTERM: 実行中の Task が終了し、Job がキューに残らなかった')
} finally {
  await queue.release()
  await database.close()
}
