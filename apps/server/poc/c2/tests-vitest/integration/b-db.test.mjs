import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { Pool } from 'pg'
import { randomUUID } from 'node:crypto'

const ns = `vitest-b-${randomUUID().slice(0, 8)}`
let pool
beforeAll(async () => {
  pool = new Pool({ connectionString: process.env.C2_APP_DB_URL, max: 2 })
  await pool.query(`insert into c2_poc.vitest_probe_runs (namespace, worker_pid, marker) values ($1,$2,$3)`, [ns, process.pid, 'setup'])
})
afterAll(async () => {
  await pool.query(`delete from c2_poc.vitest_probe_runs where namespace=$1`, [ns])
  await pool.end()
})

describe('Integration file B (isolated namespace)', () => {
  it('独立したworker PIDで別namespaceの行を参照しない', async () => {
    await new Promise((r) => setTimeout(r, 50))
    const r = await pool.query(`select worker_pid, marker from c2_poc.vitest_probe_runs where namespace=$1`, [ns])
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0].worker_pid).toBe(process.pid)
    const upd = await pool.query(`update c2_poc.vitest_probe_runs set marker='own-updated' where namespace=$1`, [ns])
    expect(upd.rowCount).toBe(1)
  })
})
