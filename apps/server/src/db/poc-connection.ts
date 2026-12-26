import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'

export function openPocDatabase(connectionString: string) {
  const pool = new Pool({ connectionString, max: 4, connectionTimeoutMillis: 3000 })
  pool.on('error', () => console.error('PostgreSQL の待機中接続が切断されました'))
  return { db: drizzle(pool), close: () => pool.end() }
}

let runtime: ReturnType<typeof openPocDatabase> | undefined

export function getPocDatabase() {
  const url = process.env.SISO_POC_DATABASE_URL
  if (!url) return undefined
  runtime ??= openPocDatabase(url)
  return runtime.db
}

export async function closePocDatabase() {
  await runtime?.close()
  runtime = undefined
}
