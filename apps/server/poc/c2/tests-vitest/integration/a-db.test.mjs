import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { Pool } from 'pg'
import { randomUUID } from 'node:crypto'

// Vitest fork workerのPIDと専用接続プールを持ち、他ファイルと名前空間を共有しないDB統合テスト
const ns = `vitest-a-${randomUUID().slice(0, 8)}`
let pool
beforeAll(async () => {
  pool = new Pool({ connectionString: process.env.C2_APP_DB_URL, max: 2 })
  await pool.query(`insert into c2_poc.vitest_probe_runs (namespace, worker_pid, marker) values ($1,$2,$3)`, [ns, process.pid, 'setup'])
})
afterAll(async () => {
  await pool.query(`delete from c2_poc.vitest_probe_runs where namespace=$1`, [ns])
  await pool.end()
})

describe('Integration file A (isolated namespace)', () => {
  it('自分のworker PIDと行だけを参照できる', async () => {
    const r = await pool.query(`select worker_pid, marker from c2_poc.vitest_probe_runs where namespace=$1`, [ns])
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0].worker_pid).toBe(process.pid)
    // 自分のnamespaceの行だけを更新でき、他のvitestプローブ行は対象外になることを確認
    const upd = await pool.query(`update c2_poc.vitest_probe_runs set marker='own-updated' where namespace=$1`, [ns])
    expect(upd.rowCount).toBe(1)
    await pool.query(`update c2_poc.vitest_probe_runs set marker='setup' where namespace=$1`, [ns])
  })
  it('確認後の行が残っている', async () => {
    const r = await pool.query(`select marker from c2_poc.vitest_probe_runs where namespace=$1`, [ns])
    expect(r.rows[0].marker).toBe('setup')
  })
})
