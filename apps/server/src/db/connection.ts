import { drizzle } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'

// 製品DB（`siso` スキーマ）。PoC接続 (poc-connection.ts) とは環境変数・接続先を分離する。
export function openDatabase(connectionString: string) {
  const pool = new Pool({ connectionString, max: 8, connectionTimeoutMillis: 3000 })
  pool.on('error', () => console.error('PostgreSQL の待機中接続が切断されました'))
  return { db: drizzle(pool), close: () => pool.end() }
}

let runtime: ReturnType<typeof openDatabase> | undefined

export function getDatabase() {
  const url = process.env.SISO_DATABASE_URL
  if (!url) return undefined
  runtime ??= openDatabase(url)
  return runtime.db
}

export async function closeDatabase() {
  await runtime?.close()
  runtime = undefined
}
