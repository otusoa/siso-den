import type { Pool, PoolClient } from 'pg'

export type Queryable = Pick<PoolClient, 'query'>

export async function withTx<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const out = await fn(client)
    await client.query('commit')
    client.release()
    return out
  } catch (err) {
    await client.query('rollback').catch(() => {})
    client.release()
    throw err
  }
}
