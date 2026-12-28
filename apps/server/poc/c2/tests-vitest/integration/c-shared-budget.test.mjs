import { describe, it, expect, afterAll } from 'vitest'
import { Pool } from 'pg'
import { randomUUID } from 'node:crypto'
import { reserveInTx, ensureAccountForBudget } from '../../src/budget-safe.mjs'

const pool = new Pool({ connectionString: process.env.C2_APP_DB_URL, max: 8 })
afterAll(async () => { await pool.end() })

// Vitest 5ではdescribeは既定で逐次実行（describe.sequentialというAPIは存在しない）
describe('共有予算アカウントの競合試験', () => {
  it('10並行予約で残枠以上の予約が発生せず、残枠・DB残高が整合する', async () => {
    const label = `c2:vitest-budget:${randomUUID().slice(0, 8)}`
    await ensureAccountForBudget(pool, { label, limitCents: 30 })
    // 1回あたり10セントの予約を12回（6本の独立接続・runIdから同時実行）
    const results = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      const client = await pool.connect()
      try {
        await client.query('begin')
        const r = await reserveInTx(client, { accountLabel: label, limitCents: 9999 /* env上書き値を入れても効かない */, runId: randomUUID(), estimateCents: 10, maxRequestCents: 20 })
        if (!r.ok) { await client.query('rollback'); return r }
        await client.query('commit')
        return r
      } catch (e) {
        await client.query('rollback')
        throw e
      } finally { client.release() }
    }))
    void results
    // 別クライアント間でrunIdを共有する二重予約を除き、ここでは残高不変条件を検証
    const acc = (await pool.query(`select * from c2_poc.budget_accounts where label=$1`, [label])).rows[0]
    expect(acc.spent_cents + acc.reserved_cents + acc.uncertain_cents).toBeLessThanOrEqual(acc.limit_cents)
    // limitは30のまま（limitCents=9999を渡しても上書きされない）
    expect(acc.limit_cents).toBe(30)
    // limit 30・1回10 -> 成功は3回のみ
    const okCount = results.filter((r) => r.ok).length
    expect(okCount).toBe(3)
  })
})
