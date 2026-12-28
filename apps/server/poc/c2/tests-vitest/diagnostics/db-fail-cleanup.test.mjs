import { it, expect, beforeAll, afterAll } from 'vitest'
import { Pool } from 'pg'

// 意図的失敗テストでも afterAll が走り専用行を片付けることを外側ドライバでDB確認するためのプローブ
const ns = process.env.VITEST_PROBE_NS
let pool
beforeAll(async () => {
  pool = new Pool({ connectionString: process.env.C2_APP_DB_URL, max: 2 })
  await pool.query(`insert into c2_poc.vitest_probe_runs (namespace, worker_pid, marker) values ($1,$2,'before-fail') on conflict do nothing`, [ns, process.pid])
})
afterAll(async () => {
  // テストが失敗しても実行される後始末（結果をマーカー列ではなく独立検証用のファイル/DBではなく専用行の削除と補助テーブル記録で示す）
  await pool.query(`delete from c2_poc.vitest_probe_runs where namespace=$1`, [ns])
  await pool.query(`insert into c2_poc.vitest_probe_runs (namespace, worker_pid, marker) values ($1,$2,'cleanup-ran') on conflict (namespace) do update set marker='cleanup-ran'`, [`cleanup-log:${ns}`, process.pid])
  await pool.end()
})

it('意図的に失敗してafterAll実行を検証する', () => {
  expect(1).toBe(2)
})
