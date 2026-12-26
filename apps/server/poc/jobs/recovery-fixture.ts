import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { openPocDatabase } from '../../src/db/poc-connection.ts'
import { recoveryRuns } from '../db/schema.ts'

export const workerOptions = {
  connectionString: 'postgresql://siso_poc_migrator:poc_migrator_local@127.0.0.1:55432/siso_poc',
  schema: 'graphile_worker_t04',
  concurrency: 1,
  noHandleSignals: true,
} as const

export const payloadSchema = z.strictObject({ runId: z.uuid() })
export const recoveryTask = 't04_recover'
export const database = openPocDatabase(workerOptions.connectionString)

export async function claim(runId: string) {
  const [row] = await database.db.update(recoveryRuns)
    .set({ attempt: sql`${recoveryRuns.attempt} + 1` })
    .where(and(eq(recoveryRuns.id, runId), isNull(recoveryRuns.result)))
    .returning({ attempt: recoveryRuns.attempt })
  return row?.attempt
}

export async function complete(runId: string, attempt: number, result: string) {
  const rows = await database.db.update(recoveryRuns).set({ result })
    .where(and(eq(recoveryRuns.id, runId), eq(recoveryRuns.attempt, attempt), isNull(recoveryRuns.result)))
    .returning({ id: recoveryRuns.id })
  return rows.length === 1
}
