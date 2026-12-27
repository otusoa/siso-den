import type { Pool, PoolClient } from 'pg'
import type { BudgetGuardRejection, BudgetScopeConfig, ProviderKind } from './types.ts'

// 新規テーブルを作らず、既存 siso.budgets の2行（全体用とProvider用）で原子予約・精算を行う。
// 全操作は同一Tx内で取得するアドバイザリロックで直列化し、limit_cents は設定値へ同期、used/reserved は累積保持する。
const LOCK_KEY_CLASS = 73902
const LOCK_KEY_ID = 1

export const globalBudgetLabel = () => 'qa08:budget:global'
export const providerBudgetLabel = (kind: ProviderKind | string) => `qa08:budget:provider:${kind}`

type BudgetRow = { id: string; limit_cents: number; reserved_cents: number; used_cents: number }

async function lockBudgetMutex(tx: Pick<PoolClient, 'query'>): Promise<void> {
  await tx.query('select pg_advisory_xact_lock($1, $2)', [LOCK_KEY_CLASS, LOCK_KEY_ID])
}

async function ensureRow(tx: Pick<PoolClient, 'query'>, label: string, limitCents: number): Promise<BudgetRow> {
  const found = await tx.query<BudgetRow>(
    'select id, limit_cents, reserved_cents, used_cents from siso.budgets where label = $1 order by id limit 1 for update',
    [label],
  )
  if (found.rows[0]) {
    await tx.query('update siso.budgets set limit_cents = $2 where id = $1', [found.rows[0].id, limitCents])
    return { ...found.rows[0], limit_cents: limitCents }
  }
  const inserted = await tx.query<BudgetRow>(
    'insert into siso.budgets (label, limit_cents) values ($1, $2) returning id, limit_cents, reserved_cents, used_cents',
    [label, limitCents],
  )
  return inserted.rows[0]
}

async function settleRowsInTx(
  tx: Pick<PoolClient, 'query'>, globalLabel: string, providerLabel: string, reservedCents: number, chargedCents: number,
) {
  for (const label of [globalLabel, providerLabel]) {
    await tx.query(
      `update siso.budgets set
         reserved_cents = greatest(0, reserved_cents - $2),
         used_cents = used_cents + $3
       where label = $1`,
      [label, reservedCents, chargedCents],
    )
  }
}

async function withTx<T>(pool: Pool, operation: (tx: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const result = await operation(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

export type BudgetLedgerOptions = {
  kind: ProviderKind
  config: BudgetScopeConfig
  globalLabel?: string
  providerLabel?: string
}

export function createBudgetLedger(options: BudgetLedgerOptions) {
  const globalLabel = options.globalLabel ?? globalBudgetLabel()
  const providerLabel = options.providerLabel ?? providerBudgetLabel(options.kind)
  // 実行回数は別プロセス・Workerと共有できる永続カウンタ行（単位は回）で管理する
  const countLabel = `${globalLabel}:count`
  const { config } = options

  const reserveInTx = async (tx: PoolClient, estimateCents: number): Promise<{ ok: true } | { ok: false; code: BudgetGuardRejection }> => {
    // Fail-Closed: 見積0（料金根拠なしや予算0由来）・予算上限0・回数上限0では絶対に予約しない
    if (!Number.isSafeInteger(estimateCents) || estimateCents <= 0) return { ok: false, code: 'budget_denied' }
    if (config.globalLimitCents <= 0 || config.providerLimitCents <= 0) return { ok: false, code: 'budget_denied' }
    if (config.maxRequests <= 0 || config.maxRequestCents <= 0) {
      return { ok: false, code: config.maxRequests <= 0 ? 'run_count_exceeded' : 'request_cap_exceeded' }
    }
    await lockBudgetMutex(tx)
    const global = await ensureRow(tx, globalLabel, config.globalLimitCents)
    const provider = await ensureRow(tx, providerLabel, config.providerLimitCents)
    const counter = await ensureRow(tx, countLabel, config.maxRequests)
    if (estimateCents > config.maxRequestCents) return { ok: false, code: 'request_cap_exceeded' }
    const countRemaining = counter.limit_cents - counter.used_cents - counter.reserved_cents
    if (countRemaining < 1) return { ok: false, code: 'run_count_exceeded' }
    const globalRemaining = global.limit_cents - global.used_cents - global.reserved_cents
    const providerRemaining = provider.limit_cents - provider.used_cents - provider.reserved_cents
    if (globalRemaining < estimateCents || providerRemaining < estimateCents) return { ok: false, code: 'budget_denied' }
    for (const id of [global.id, provider.id]) {
      await tx.query('update siso.budgets set reserved_cents = reserved_cents + $2 where id = $1', [id, estimateCents])
    }
    await tx.query('update siso.budgets set reserved_cents = reserved_cents + 1 where id = $1', [counter.id])
    return { ok: true }
  }

  const settleInTx = async (tx: PoolClient, args: { reservedCents: number; chargedCents: number }): Promise<void> => {
    await lockBudgetMutex(tx)
    await settleRowsInTx(tx, globalLabel, providerLabel, args.reservedCents, args.chargedCents)
    // 実行カウンタの予約枠を確定へ移す（拒否分も安全側で消費カウントにし、枠の二重利用を防ぐ）
    await tx.query(
      'update siso.budgets set reserved_cents = greatest(0, reserved_cents - 1), used_cents = used_cents + 1 where label = $1',
      [countLabel],
    )
  }

  // 比較ランナーなど Worker/Run 外から使う場合の、予約→外部呼出→精算ラッパー
  // 注意: 例外時も予約の枠返却は試みるが、到達不明の外部課金を0円にしないよう chargedCents=0 の返却に留める設計ではなく、
  // 呼出し側で正常・異常・結果不明を戻り値の chargedCents で明示する（adapter.invoke は例外を投げず分類済み結果を返す契約）。
  async function runWithReservation<T>(
    pool: Pool,
    estimateCents: number,
    operation: () => Promise<{ chargedCents: number; value: T }>,
  ): Promise<{ reserved: false; code: BudgetGuardRejection } | { reserved: true; value: T }> {
    const guard = await withTx(pool, tx => reserveInTx(tx, estimateCents))
    if (!guard.ok) return { reserved: false, code: guard.code }
    try {
      const result = await operation()
      await withTx(pool, tx => settleInTx(tx, { reservedCents: estimateCents, chargedCents: result.chargedCents }))
      return { reserved: true, value: result.value }
    } catch (error) {
      // 予約返却の成否は独立したTxで行い、元の例外を握りつぶさない
      await withTx(pool, tx => settleInTx(tx, { reservedCents: estimateCents, chargedCents: 0 })).catch(() => {})
      throw error
    }
  }

  return { reserveInTx, settleInTx, runWithReservation }
}
