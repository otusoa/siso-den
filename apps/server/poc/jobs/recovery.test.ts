import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { eq, sql } from 'drizzle-orm'
import { makeWorkerUtils, run, runOnce } from 'graphile-worker'
import { z } from 'zod'
import { recoveryRuns } from '../db/schema.ts'
import { claim, complete, database, payloadSchema, recoveryTask, workerOptions } from './recovery-fixture.ts'

let queue: Awaited<ReturnType<typeof makeWorkerUtils>>
before(async () => {
  queue = await makeWorkerUtils(workerOptions)
  await queue.migrate()
})
after(async () => {
  await Promise.all([queue?.release(), database.close()])
})

async function createRun() {
  const [row] = await database.db.insert(recoveryRuns).values({}).returning()
  return row.id
}

async function getRun(runId: string) {
  const [row] = await database.db.select().from(recoveryRuns).where(eq(recoveryRuns.id, runId))
  return row
}

async function getJob(id: string) {
  const { rows: [job] } = await database.db.execute<{ attempts: number; locked_by: string | null; last_error: string | null }>(
    sql`select attempts, locked_by, last_error from graphile_worker_t04.jobs where id = ${id}`,
  )
  return job
}

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(100)
  }
  assert.fail('期限までに Worker の状態が変化しなかった')
}

function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

test('一時障害後は Graphile Worker が再試行して結果を確定する', async () => {
  const runId = await createRun()
  const job = await queue.addJob('t04_retry', { runId }, { maxAttempts: 2 })
  const runner = await run({
    ...workerOptions,
    pollInterval: 100,
    taskList: {
      t04_retry: async (rawPayload) => {
        const { runId } = payloadSchema.parse(rawPayload)
        const attempt = await claim(runId)
        assert.ok(attempt)
        if (attempt === 1) throw new Error('一時障害')
        assert.equal(await complete(runId, attempt, '再試行で確定'), true)
      },
    },
  })
  try {
    await until(async () => (await getJob(job.id))?.last_error === '一時障害')
    await until(async () => (await getJob(job.id)) === undefined)
    assert.deepEqual(await getRun(runId), { id: runId, attempt: 2, result: '再試行で確定' })
  } finally {
    await runner.stop()
  }
})

test('試行上限に達した Job は再起動しても増えず、失敗情報が残る', async () => {
  const runId = await createRun()
  const job = await queue.addJob('t04_permanent', { runId }, { maxAttempts: 1 })
  const taskList = {
    t04_permanent: async () => {
      await claim(runId)
      throw new Error('再試行対象外の検証用エラー')
    },
  }
  await runOnce({ ...workerOptions, taskList })
  await runOnce({ ...workerOptions, taskList })
  assert.deepEqual(await getJob(job.id), {
    attempts: 1, locked_by: null, last_error: '再試行対象外の検証用エラー',
  })
  assert.deepEqual(await getRun(runId), { id: runId, attempt: 1, result: null })
  await queue.completeJobs([job.id])
})

test('通常停止は実行中の Job の完了を待つ', async () => {
  const runId = await createRun()
  const job = await queue.addJob('t04_stop', { runId })
  const finish = gate()
  const runner = await run({
    ...workerOptions,
    preset: { worker: { completeJobBatchDelay: 0 } },
    taskList: {
      t04_stop: async () => {
        const attempt = await claim(runId)
        assert.ok(attempt)
        await finish.promise
        assert.equal(await complete(runId, attempt, '停止前に確定'), true)
      },
    },
  })
  try {
    await until(async () => (await getRun(runId)).attempt === 1)
  } finally {
    const stopped = runner.stop()
    finish.release()
    await stopped
    await runner.promise
  }
  await until(async () => (await getJob(job.id)) === undefined)
  assert.equal((await getRun(runId)).result, '停止前に確定')
})

test('強制終了した Worker の Job を復旧し、古い実行権での確定を拒否する', async () => {
  const runId = await createRun()
  const job = await queue.addJob(recoveryTask, { runId }, { maxAttempts: 3 })
  const child = spawn(process.execPath, [fileURLToPath(new URL('./crash-worker.ts', import.meta.url))], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  const exited = once(child, 'exit')
  const signal = AbortSignal.timeout(10000)
  let claimFromChild: { workerId: string; attempt: number }
  try {
    const message = await Promise.race([
      once(child, 'message', { signal }).then(([message]) => message),
      exited.then(() => { throw new Error('Job の取得前に Worker が終了した') }),
    ])
    claimFromChild = z.object({ workerId: z.string().min(1), attempt: z.literal(1) }).parse(message)
    assert.equal((await getJob(job.id)).locked_by, claimFromChild.workerId)
  } finally {
    child.kill('SIGKILL')
    await exited
  }

  const taskList = {
    [recoveryTask]: async (rawPayload: unknown) => {
      const { runId } = payloadSchema.parse(rawPayload)
      const attempt = await claim(runId)
      assert.ok(attempt)
      assert.equal(await complete(runId, claimFromChild.attempt, '古い結果'), false)
      assert.equal(await complete(runId, attempt, '復旧後の結果'), true)
    },
  }
  await runOnce({ ...workerOptions, taskList })
  assert.equal((await getJob(job.id)).locked_by, claimFromChild.workerId)
  assert.equal((await getRun(runId)).result, null)
  await queue.forceUnlockWorkers([claimFromChild.workerId])
  await runOnce({ ...workerOptions, taskList })
  assert.deepEqual(await getRun(runId), { id: runId, attempt: 2, result: '復旧後の結果' })
  assert.equal(await getJob(job.id), undefined)
})

test('同じ Run に対する別々の Job が競合しても成果の確定は一度だけ', async () => {
  const runId = await createRun()
  const jobs = await Promise.all([queue.addJob('t04_duplicate', { runId }), queue.addJob('t04_duplicate', { runId })])
  assert.notEqual(jobs[0].id, jobs[1].id)
  const claimed = gate()
  let started = 0
  const results: boolean[] = []
  await runOnce({
    ...workerOptions,
    concurrency: 2,
    taskList: {
      t04_duplicate: async () => {
        const attempt = await claim(runId)
        assert.ok(attempt)
        if (++started === 2) claimed.release()
        await Promise.race([
          claimed.promise,
          delay(5000, undefined, { ref: false }).then(() => { throw new Error('同時に実行する Job が取得されなかった') }),
        ])
        results.push(await complete(runId, attempt, '確定結果'))
      },
    },
  })
  assert.deepEqual(results.sort(), [false, true])
  assert.deepEqual(await getRun(runId), { id: runId, attempt: 2, result: '確定結果' })
  assert.deepEqual(await Promise.all(jobs.map(({ id }) => getJob(id))), [undefined, undefined])
})
