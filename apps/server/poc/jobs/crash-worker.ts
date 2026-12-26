import { run } from 'graphile-worker'
import { claim, payloadSchema, recoveryTask, workerOptions } from './recovery-fixture.ts'

if (!process.send) throw new Error('検証用 Worker は IPC 接続が必要です')

const runner = await run({
  ...workerOptions,
  taskList: {
    [recoveryTask]: async (rawPayload, helpers) => {
      const { runId } = payloadSchema.parse(rawPayload)
      const attempt = await claim(runId)
      process.send?.({ workerId: helpers.job.locked_by, attempt })
      await new Promise<void>(() => {})
    },
  },
})
await runner.promise
