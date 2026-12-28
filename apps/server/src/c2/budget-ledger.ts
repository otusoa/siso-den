import { randomUUID } from 'node:crypto'
import { C2_MAX_REQUEST_CENTS, C2_TRANSFER_BUDGET_LABEL } from './constants.ts'
import { lockC2Run, type Queryable } from './tx.ts'

export type CostState = 'reserved' | 'released' | 'settled' | 'uncertain'

export type BudgetRow = {
  id: string
  limit_cents: number
  reserved_cents: number
  used_cents: number
  uncertain_cents: number
}

export type ReservationRow = {
  id: string
  run_id: string
  attempt_id: string | null
  budget_id: string
  reserved_cents: number
  charged_cents: number | null
  state: CostState
}

// C1 (C1_EVALUATION_BUDGET_LABEL) とは別の C2 専用予算枠をサーバー側で解決する。
// 環境変数 SISO_C2_TRANSFER_BUDGET_ID があれば UUID と固定ラベルの両方一致を要求し、無ければラベル一致1行のみを許可（曖昧ならFail-Closed）。
export async function findC2TransferBudget(queryable: Queryable, rawEnvId = process.env.SISO_C2_TRANSFER_BUDGET_ID): Promise<BudgetRow | null> {
  if (rawEnvId !== undefined) {
    if (!/^[0-9a-f-]{36}$/i.test(rawEnvId)) return null
    const rows = (await queryable.query(
      `select id, limit_cents, reserved_cents, used_cents, uncertain_cents from siso.budgets where id=$1 and label=$2`,
      [rawEnvId, C2_TRANSFER_BUDGET_LABEL],
    )).rows as BudgetRow[]
    return rows.length === 1 ? rows[0] : null
  }
  const rows = (await queryable.query(
    `select id, limit_cents, reserved_cents, used_cents, uncertain_cents from siso.budgets where label=$1`,
    [C2_TRANSFER_BUDGET_LABEL],
  )).rows as BudgetRow[]
  return rows.length === 1 ? rows[0] : null
}

// ロック順序の統一: 必ず budget の advisory xact lock を Preview行ロック・予約行ロックより先に取得する
export async function lockBudgetAccount(tx: Queryable, budgetId: string): Promise<void> {
  await tx.query('select pg_advisory_xact_lock(73950, hashtext($1))', [budgetId])
}

export async function getReservationForRun(tx: Queryable, runId: string): Promise<ReservationRow | null> {
  return ((await tx.query(`select * from siso.budget_reservations where run_id=$1`, [runId])).rows[0] as ReservationRow | undefined) ?? null
}

// Confirmトランザクション内で呼ぶ。limit_cents は一切更新せず、残額条件付きUPDATEでのみ予約する。
export async function reserveInTx(
  tx: Queryable,
  params: { budgetId: string; runId: string; estimateCents: number; maxRequestCents?: number },
): Promise<{ ok: true; reservation: ReservationRow; reused: boolean } | { ok: false; code: string }> {
  const { budgetId, runId, estimateCents, maxRequestCents = C2_MAX_REQUEST_CENTS } = params
  if (!Number.isSafeInteger(estimateCents) || estimateCents <= 0) return { ok: false, code: 'budget_estimate_invalid' }
  if (!Number.isSafeInteger(maxRequestCents) || maxRequestCents <= 0 || estimateCents > maxRequestCents) return { ok: false, code: 'request_cap_exceeded' }

  await lockBudgetAccount(tx, budgetId)

  const existing = (await tx.query(`select * from siso.budget_reservations where run_id=$1 for update`, [runId])).rows[0] as ReservationRow | undefined
  if (existing) {
    if (existing.state === 'reserved') return { ok: true, reused: true, reservation: existing }
    return { ok: false, code: 'reservation_already_terminal' }
  }

  const budget = (await tx.query(`select id from siso.budgets where id=$1 for update`, [budgetId])).rows[0]
  if (!budget) return { ok: false, code: 'budget_not_found' }

  // AI-I6 利用可能額 = limit - used - reserved - uncertain。limit_cents は決して書き換えない。
  const upd = await tx.query(
    `update siso.budgets
        set reserved_cents = reserved_cents + $2
      where id=$1
        and used_cents + reserved_cents + uncertain_cents + $2 <= limit_cents
      returning id`,
    [budgetId, estimateCents],
  )
  if (!upd.rows[0]) return { ok: false, code: 'budget_denied' }

  const reservationId = randomUUID()
  const ins = await tx.query(
    `insert into siso.budget_reservations (id, run_id, budget_id, reserved_cents, state)
     values ($1,$2,$3,$4,'reserved') returning *`,
    [reservationId, runId, budgetId, estimateCents],
  )
  await tx.query(
    `insert into siso.budget_ledger_entries (idempotency_key, reservation_id, budget_id, kind, reserved_delta, meta)
     values ($1,$2,$3,'reserve',$4,$5::jsonb)`,
    [`reserve:${runId}`, reservationId, budgetId, estimateCents, JSON.stringify({ runId })],
  )
  return { ok: true, reservation: ins.rows[0] as ReservationRow, reused: false }
}

export async function linkAttemptToReservationInTx(tx: Queryable, { runId, attemptId }: { runId: string; attemptId: string }) {
  const current = await getReservationForRun(tx, runId)
  if (!current) return { ok: false as const }
  await lockBudgetAccount(tx, current.budget_id)
  const r = (await tx.query(`select * from siso.budget_reservations where run_id=$1 for update`, [runId])).rows[0] as ReservationRow | undefined
  if (!r || r.state !== 'reserved') return { ok: false as const }
  if (r.attempt_id && r.attempt_id !== attemptId) return { ok: false as const, reason: 'reservation_already_linked_to_other_attempt' }
  if (!r.attempt_id) await tx.query(`update siso.budget_reservations set attempt_id=$2, updated_at=now() where id=$1`, [r.id, attemptId])
  return { ok: true as const }
}

// 費用状態遷移（冪等・二重返却/二重精算防止）：
// - reserved -> released：予約額Pを reserved から全額減算（0円返却の確定は未送信が確定した場合のみ呼ぶ）
// - reserved -> settled：reserved から P 減算し used に実費 C を加算（C>P でも実費を隠さず計上）
// - reserved -> uncertain：reserved から P 減算し uncertain へ P を移す（未知≠無料、解放しない）
// - uncertain -> settled：uncertain から P 減算し used に実費 C を加算
// 勝者1回のみが台帳追記と残高更新を行い、idempotency_key UNIQUE が多重実行を最終的に拒否してTx全体をROLLBACKさせる。
export async function transitionCostInTx(
  tx: Queryable,
  params: { runId: string; targetCostState: 'released' | 'settled' | 'uncertain'; chargedCents?: number; reason?: string },
): Promise<{ ok: true; duplicate: boolean; state: CostState } | { ok: false; code: string; currentState?: CostState }> {
  const { runId, targetCostState, chargedCents, reason } = params
  const pre = (await tx.query(`select budget_id from siso.budget_reservations where run_id=$1`, [runId])).rows[0] as { budget_id: string } | undefined
  if (!pre) return { ok: false, code: 'reservation_not_found' }
  await lockBudgetAccount(tx, pre.budget_id)

  const r = (await tx.query(`select * from siso.budget_reservations where run_id=$1 for update`, [runId])).rows[0] as ReservationRow | undefined
  if (!r) return { ok: false, code: 'reservation_not_found' }
  const currentState = r.state
  if (currentState === targetCostState) return { ok: true, duplicate: true, state: currentState }
  if (currentState === 'released' || currentState === 'settled') return { ok: false, code: 'illegal_cost_transition_from_terminal', currentState }
  if (targetCostState === 'uncertain' && currentState !== 'reserved') return { ok: false, code: 'illegal_cost_transition' }
  if (targetCostState === 'settled' && currentState === 'uncertain' && (!Number.isSafeInteger(chargedCents) || (chargedCents ?? -1) < 0)) {
    return { ok: false, code: 'settled_cost_invalid' }
  }

  const b = (await tx.query(`select id from siso.budgets where id=$1 for update`, [r.budget_id])).rows[0]
  if (!b) throw new Error('budget_row_missing_rollback')

  const P = Number(r.reserved_cents)
  const C = targetCostState === 'released' ? 0 : targetCostState === 'settled' ? Number(chargedCents ?? 0) : P
  let sql: string
  let paramsList: unknown[]
  if (currentState === 'reserved' && targetCostState === 'released') {
    sql = `update siso.budgets set reserved_cents = reserved_cents - $2 where id=$1 returning id`
    paramsList = [r.budget_id, P]
  } else if (currentState === 'reserved' && targetCostState === 'settled') {
    sql = `update siso.budgets set reserved_cents = reserved_cents - $2, used_cents = used_cents + $3 where id=$1 returning id`
    paramsList = [r.budget_id, P, C]
  } else if (currentState === 'reserved' && targetCostState === 'uncertain') {
    sql = `update siso.budgets set reserved_cents = reserved_cents - $2, uncertain_cents = uncertain_cents + $2 where id=$1 returning id`
    paramsList = [r.budget_id, P]
  } else {
    // uncertain -> settled
    sql = `update siso.budgets set uncertain_cents = uncertain_cents - $2, used_cents = used_cents + $3 where id=$1 returning id`
    paramsList = [r.budget_id, P, C]
  }
  const upd = await tx.query(sql, paramsList)
  if (!upd.rows.length) throw new Error('budget_balance_update_failed_rollback')

  const ures = await tx.query(
    `update siso.budget_reservations set state=$2, charged_cents=$3, updated_at=now() where id=$1 and state=$4 returning id`,
    [r.id, targetCostState, targetCostState === 'released' ? 0 : C, currentState],
  )
  if (ures.rows.length !== 1) throw new Error('reservation_cas_failed_rollback')

  const kind = currentState === 'reserved' && targetCostState === 'released' ? 'release'
    : targetCostState === 'uncertain' ? 'uncertain' : 'settle'
  const idemKey = currentState === 'uncertain' && targetCostState === 'settled'
    ? `settle-after-uncertain:${r.id}`
    : `${kind}:${r.id}`
  await tx.query(
    `insert into siso.budget_ledger_entries (idempotency_key, reservation_id, budget_id, kind, reserved_delta, spent_delta, uncertain_delta, meta)
     values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
    [
      idemKey, r.id, r.budget_id, kind,
      currentState === 'reserved' ? -P : 0,
      targetCostState === 'settled' ? C : 0,
      kind === 'uncertain' ? P : (currentState === 'uncertain' ? -P : 0),
      JSON.stringify({ reason: reason || kind, provisionalCents: P, chargedCents: C, runId }),
    ],
  )
  return { ok: true, duplicate: false, state: targetCostState }
}

// 後日の費用確定・差額調整。元の台帳行をUPDATEせず adjust 行を追記する。
// 冪等順序: idempotency_key の INSERT ON CONFLICT DO NOTHING を先に行い、新規挿入できた場合だけ残高を更新する。
export async function appendCostAdjustmentInTx(
  tx: Queryable,
  params: { runId: string; confirmedCostCents: number; adjustmentId: string },
): Promise<{ ok: true; duplicate: boolean; deltaCents?: number } | { ok: false; code: string }> {
  const { runId, confirmedCostCents, adjustmentId } = params
  if (!Number.isSafeInteger(confirmedCostCents) || confirmedCostCents < 0 || !adjustmentId) return { ok: false, code: 'adjustment_input_invalid' }
  if (!await lockC2Run(tx, runId)) return { ok: false, code: 'reservation_not_found' }
  const pre = (await tx.query(`select budget_id from siso.budget_reservations where run_id=$1`, [runId])).rows[0] as { budget_id: string } | undefined
  if (!pre) return { ok: false, code: 'reservation_not_found' }
  await lockBudgetAccount(tx, pre.budget_id)

  const r = (await tx.query(`select * from siso.budget_reservations where run_id=$1 for update`, [runId])).rows[0] as ReservationRow | undefined
  if (!r) return { ok: false, code: 'reservation_not_found' }
  if (r.state !== 'uncertain' && r.state !== 'settled') return { ok: false, code: 'adjustment_not_allowed_for_state' }

  const fromUncertain = r.state === 'uncertain'
  const prevProvisional = Number(fromUncertain ? r.reserved_cents : (r.charged_cents ?? 0))
  const spentDelta = fromUncertain ? confirmedCostCents : confirmedCostCents - prevProvisional
  const uncertainDelta = fromUncertain ? -prevProvisional : 0
  // 冪等キーは予約ID＋調整IDのみで決定する（初回適用で uncertain→settled に状態が変わっても再試行時のキーが変わらない）
  const ins = await tx.query(
    `insert into siso.budget_ledger_entries (idempotency_key, reservation_id, budget_id, kind, reserved_delta, spent_delta, uncertain_delta, meta)
     values ($1,$2,$3,'adjust',0,$4,$5,$6::jsonb) on conflict (idempotency_key) do nothing returning id`,
    [`adjust:${r.id}:${adjustmentId}`, r.id, r.budget_id, spentDelta, uncertainDelta,
      JSON.stringify({ adjustmentId, fromState: r.state, provisionalCents: prevProvisional, confirmedCostCents, runId })],
  )
  if (!ins.rows.length) return { ok: true, duplicate: true }

  if (fromUncertain) {
    await tx.query(
      `update siso.budgets set uncertain_cents = uncertain_cents - $2, used_cents = used_cents + $3 where id=$1`,
      [r.budget_id, prevProvisional, confirmedCostCents],
    )
    await tx.query(`update siso.budget_reservations set state='settled', charged_cents=$2, updated_at=now() where id=$1`, [r.id, confirmedCostCents])
  } else {
    await tx.query(`update siso.budgets set used_cents = used_cents + $2 where id=$1`, [r.budget_id, spentDelta])
    await tx.query(`update siso.budget_reservations set charged_cents=$2, updated_at=now() where id=$1`, [r.id, confirmedCostCents])
  }
  return { ok: true, duplicate: false, deltaCents: spentDelta }
}
