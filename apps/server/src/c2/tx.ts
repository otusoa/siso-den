import { AsyncLocalStorage } from 'node:async_hooks'
import { setTimeout } from 'node:timers/promises'
import type { Pool, PoolClient } from 'pg'

export type Queryable = Pick<PoolClient, 'query'>

const activeTransaction = new AsyncLocalStorage<{ nested: boolean }>()

export function isRetryableTxError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    (error.code === '40P01' || error.code === '40001')
}

export async function lockC2Run(tx: Queryable, runId: string) {
  return (await tx.query<{ status: string }>(
    'select status from siso.runs where id=$1 for update', [runId],
  )).rows[0]
}

export async function withTx<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const parent = activeTransaction.getStore()
  if (parent) parent.nested = true
  const maxAttempts = parent ? 1 : 3
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect()
    let commitAttempted = false
    let discardClient = false
    const scope = { nested: false }
    try {
      await client.query('begin')
      const out = await activeTransaction.run(scope, () => fn(client))
      commitAttempted = true
      await client.query('commit')
      return out
    } catch (error) {
      try {
        await client.query('rollback')
      } catch {
        discardClient = true
      }
      // 内側の独立したトランザクションにはコミット済みの処理があり得る。
      if (commitAttempted || scope.nested || attempt >= maxAttempts || !isRetryableTxError(error)) throw error
      discardClient = true
    } finally {
      client.release(discardClient)
    }
    await setTimeout(Math.random() * 20 * 2 ** (attempt - 1))
  }
}
