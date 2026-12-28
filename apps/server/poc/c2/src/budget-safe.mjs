import { randomUUID } from 'node:crypto'

// C2-PoC-07 / C2-PoC-08 用の安全な予算予約・精算（PoC専用テーブル c2_poc.* を使用）。
// 設計原則：
// - reserve時に limit_cents をenv値で上書きしない（QA-08 ensureRow の欠陥対策）
// - 同一runIdの予約は1回だけ。advisory xact lockでスコープごとに直列化し、条件付きUPDATEで残額判定
// - 状態遷移は条件付きUPDATE(CAS)＋一意な idempotency_key の台帳追記で二重適用を防ぐ
// - 元の台帳行をUPDATEせず、差額調整も新規行の追記として記録

async function lockAccount(tx, label) {
  await tx.query('select pg_advisory_xact_lock(73950, hashtext($1))', [label])
}

export async function createAccount(admin, { label, limitCents, kind = 'money' }) {
  const b = (await admin.query(`insert into siso.budgets (label, limit_cents) values ($1,$2) returning id`, [label, limitCents])).rows[0]
  const a = (await admin.query(`insert into c2_poc.budget_accounts (budget_id, label, limit_cents) values ($1,$2,$3) on conflict (label) do update set label=excluded.label returning *`, [b.id, label, limitCents])).rows[0]
  return { ...a, kind }
}

// Confirmトランザクション内で呼ぶ（呼び出し側がBEGIN/COMMITを所有）
export async function reserveInTx(tx, { accountLabel, limitCents, runId, estimateCents, maxRequestCents }) {
  if (!Number.isSafeInteger(estimateCents) || estimateCents <= 0) return { ok: false, code: 'budget_denied' }
  if (!Number.isSafeInteger(maxRequestCents) || maxRequestCents <= 0 || estimateCents > maxRequestCents) return { ok: false, code: 'request_cap_exceeded' }
  await lockAccount(tx, accountLabel)

  // 同一Runの二重予約は既存行を返して二重加算しない（ただしactive予約のみ）
  const existing = await tx.query(`select * from c2_poc.budget_reservations where run_id=$1 for update`, [runId])
  if (existing.rows[0]) {
    const r = existing.rows[0]
    return r.state === 'reserved' || r.state === 'uncertain' ? { ok: true, reused: true, reservation: r } : { ok: false, code: 'reservation_already_terminal' }
  }

  // アカウント未作成時のみ、最初の定義値を設定して作成（既存limitは上書きしない）
  await tx.query(
    `insert into c2_poc.budget_accounts (budget_id, label, limit_cents)
     select id, $1, $2 from siso.budgets where label=$1
     on conflict (label) do nothing`,
    [accountLabel, limitCents],
  )
  // アカウント行をロック（無ければ不足）
  const acc = (await tx.query(`select * from c2_poc.budget_accounts where label=$1 for update`, [accountLabel])).rows[0]
  if (!acc) return { ok: false, code: 'budget_denied' }

  const upd = await tx.query(
    `update c2_poc.budget_accounts
     set reserved_cents = reserved_cents + $2
     where budget_id=$1 and spent_cents + reserved_cents + uncertain_cents + $2 <= limit_cents
     returning *`,
    [acc.budget_id, estimateCents],
  )
  if (!upd.rows[0]) return { ok: false, code: 'budget_denied' }

  // siso.budgets の可視カウンタも同Txで整合（非正のreservedを作らない正順序）
  await tx.query(`update siso.budgets set reserved_cents = reserved_cents + $2 where id=$1`, [acc.budget_id, estimateCents])

  const reservationId = randomUUID()
  const ins = await tx.query(
    `insert into c2_poc.budget_reservations (id, run_id, budget_id, provider_label, reserved_cents, state)
     values ($1,$2,$3,$4,$5,'reserved') returning *`,
    [reservationId, runId, acc.budget_id, accountLabel, estimateCents],
  )
  await tx.query(
    `insert into c2_poc.budget_ledger (idempotency_key, reservation_id, budget_id, kind, reserved_delta, meta)
     values ($1,$2,$3,'reserve',$4,$5::jsonb)`,
    [`reserve:${runId}`, reservationId, acc.budget_id, estimateCents, JSON.stringify({ accountLabel, runId })],
  )
  return { ok: true, reservation: ins.rows[0], reused: false }
}

// Confirm時の予約枠の事前検証と、二重予約を防ぐための「アカウント行作成」（予約自体はreserveInTxで行う）
export async function ensureAccountForBudget(admin, { label, limitCents }) {
  const b = (await admin.query(`insert into siso.budgets (label, limit_cents) values ($1,$2) on conflict do nothing returning id`, [label, limitCents])).rows[0]
  const bid = b?.id || (await admin.query(`select id from siso.budgets where label=$1 limit 1`, [label])).rows[0].id
  await admin.query(`insert into c2_poc.budget_accounts (budget_id, label, limit_cents) values ($1,$2,$3) on conflict (label) do nothing`, [bid, label, limitCents])
  const a = (await admin.query(`select * from c2_poc.budget_accounts where label=$1`, [label])).rows[0]
  // 既存アカウントlimitと要求limitが異なる場合、reserveInTx側のlimitCentsを無視してDBのlimitを正とする
  return a
}

export async function getReservationForRun(tx, runId) {
  return (await tx.query(`select * from c2_poc.budget_reservations where run_id=$1`, [runId])).rows[0] || null
}

export async function linkAttemptToReservationInTx(tx, { runId, attemptId }) {
  const r = await tx.query(`select * from c2_poc.budget_reservations where run_id=$1 for update`, [runId])
  if (!r.rows[0]) return { ok: false }
  const res = r.rows[0]
  if (res.attempt_id && res.attempt_id !== attemptId) return { ok: false, reason: 'reservation_already_linked_to_other_attempt' }
  if (!res.attempt_id) await tx.query(`update c2_poc.budget_reservations set attempt_id=$2, updated_at=now() where id=$1`, [res.id, attemptId])
  return { ok: true, reservation: { ...res, attempt_id: attemptId } }
}

// 費用状態遷移。targetCostState: released / settled / uncertain
// - reserved -> released：予約全額返却（未送信確定時のみ）
// - reserved -> settled：実費で確定（送信前失敗はchargedCents=0で精算＝reserved解放）
// - reserved -> uncertain：到達不明として予約額をuncertainへ移す（0円・解放しない）
export async function transitionCostInTx(tx, { runId, targetCostState, chargedCents, eventKey, reason }) {
  await lockAccount(tx, `reservation:${runId}`)
  const r = (await tx.query(`select * from c2_poc.budget_reservations where run_id=$1 for update`, [runId])).rows[0]
  if (!r) throw new Error('reservation_not_found')
  const currentState = r.state
  // 冪等：同一遷移または終端済みへの同一内容は何も加算せず現在状態を返す
  if (currentState === targetCostState) return { ok: true, duplicate: true, state: currentState, reservation: r }
  if (currentState === 'released' || currentState === 'settled') return { ok: false, code: 'illegal_cost_transition_from_terminal', currentState }

  // uncertain -> settled の後日確定も許可する
  const isUncertainToSettled = currentState === 'uncertain' && targetCostState === 'settled'
  if (!isUncertainToSettled && !['released', 'settled', 'uncertain'].includes(targetCostState)) return { ok: false, code: 'unknown_target_cost_state' }

  const acc = (await tx.query(`select * from c2_poc.budget_accounts where budget_id=$1 for update`, [r.budget_id])).rows[0]
  const P = Number(r.reserved_cents)
  const C = targetCostState === 'released' ? 0 : (targetCostState === 'settled' ? Number(chargedCents ?? 0) : P)

  let sql, params
  if (currentState === 'reserved' && targetCostState === 'released') {
    sql = `update c2_poc.budget_accounts set reserved_cents = reserved_cents - $2 where budget_id=$1 returning *`
    params = [acc.budget_id, P]
  } else if (currentState === 'reserved' && targetCostState === 'settled') {
    // 確定Usageが予約額より大きい場合でも実費を隠さずspentに計上（新規予約はremaining<=0で自然に止まる）
    sql = `update c2_poc.budget_accounts set reserved_cents = reserved_cents - $2, spent_cents = spent_cents + $3 where budget_id=$1 returning *`
    params = [acc.budget_id, P, C]
  } else if (currentState === 'reserved' && targetCostState === 'uncertain') {
    sql = `update c2_poc.budget_accounts set reserved_cents = reserved_cents - $2, uncertain_cents = uncertain_cents + $2 where budget_id=$1 returning *`
    params = [acc.budget_id, P]
  } else if (isUncertainToSettled) {
    // uncertainの暫定確保分Pを解放し、実費Cをspentへ計上（差額 P-C は枠へ戻る、C>Pなら追加消費となる）
    sql = `update c2_poc.budget_accounts set uncertain_cents = uncertain_cents - $2, spent_cents = spent_cents + $3 where budget_id=$1 returning *`
    params = [acc.budget_id, P, C]
  }
  const upd = await tx.query(sql, params)
  if (upd.rows.length !== 1) throw new Error('budget_account_update_failed_rollback')

  // siso.budgets のカウンタも同期（spentのみusedへ、reservedの減少は予約分）
  if (currentState === 'reserved') {
    await tx.query(`update siso.budgets set reserved_cents = greatest(0, reserved_cents - $2), used_cents = used_cents + $3 where id=$1`, [acc.budget_id, P, targetCostState === 'settled' ? C : 0])
  } else if (isUncertainToSettled) {
    await tx.query(`update siso.budgets set used_cents = used_cents + $2 where id=$1`, [acc.budget_id, C])
  }

  const ures = await tx.query(
    `update c2_poc.budget_reservations set state=$2, charged_cents=$3, updated_at=now() where id=$1 and state=$4 returning *`,
    [r.id, targetCostState, targetCostState === 'released' ? 0 : C, currentState],
  )
  if (ures.rows.length !== 1) throw new Error('reservation_cas_failed_rollback')

  const kind = currentState === 'reserved' && targetCostState === 'released' ? 'release'
    : isUncertainToSettled ? 'settle-after-uncertain'
    : targetCostState === 'uncertain' ? 'uncertain' : 'settle'
  // UNIQUE(idempotency_key)があるため、万が一重複キーが来ればINSERTで失敗しTx全体がROLLBACKされる（二重加算は確定しない）
  await tx.query(
    `insert into c2_poc.budget_ledger (idempotency_key, reservation_id, budget_id, kind, reserved_delta, spent_delta, uncertain_delta, meta)
     values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
    [eventKey || `${kind}:${r.id}`, r.id, acc.budget_id, kind,
     kind === 'release' || kind === 'settle' || kind === 'uncertain' ? -P : 0,
     targetCostState === 'settled' ? C : 0,
     kind === 'uncertain' ? P : (isUncertainToSettled ? -P : 0),
     JSON.stringify({ reason: reason || kind, provisionalCents: P, chargedCents: C, runId })],
  )
  return { ok: true, duplicate: false, state: targetCostState, previous: r }
}

// 後日費用確定時の「冪等な差額調整追記」（暫定精算や元の台帳行を上書きしない）
// 前の暫定確定で既に spent に入っている暫定金額 P を、後日判明の実費 A との差分だけ動かす（spentは増減のみ、uncertainは不変）
export async function appendCostAdjustmentInTx(tx, { runId, confirmedCostCents, adjustmentId }) {
  const r = (await tx.query(`select * from c2_poc.budget_reservations where run_id=$1 for update`, [runId])).rows[0]
  if (!r) throw new Error('reservation_not_found')
  const key = `adjust:${adjustmentId}`
  const fromUncertain = r.state === 'uncertain'
  const prevProvisional = Number(r.charged_cents ?? r.reserved_cents)

  if (fromUncertain) {
    // 暫定uncertain枠Pを解放して実費Aをspentへ移す（元のuncertain台帳行は残したまま新規行のみ追記）
    const ins = await tx.query(
      `insert into c2_poc.budget_ledger (idempotency_key, reservation_id, budget_id, kind, uncertain_delta, spent_delta, meta)
       values ($1,$2,$3,'adjust', $4, $5, $6::jsonb) on conflict (idempotency_key) do nothing returning id`,
      [key, r.id, r.budget_id, -prevProvisional, confirmedCostCents, JSON.stringify({ adjustmentId, fromState: 'uncertain', provisionalCents: prevProvisional, confirmedCostCents, runId })],
    )
    if (!ins.rows.length) return { ok: true, duplicate: true }
    await tx.query(`update c2_poc.budget_accounts set uncertain_cents = uncertain_cents - $2, spent_cents = spent_cents + $3 where budget_id=$1`, [r.budget_id, prevProvisional, confirmedCostCents])
    await tx.query(`update siso.budgets set used_cents = used_cents + $2 where id=$1`, [r.budget_id, confirmedCostCents])
    await tx.query(`update c2_poc.budget_reservations set state='settled', charged_cents=$2, updated_at=now() where id=$1`, [r.id, confirmedCostCents])
    return { ok: true, duplicate: false, deltaCents: confirmedCostCents - prevProvisional, fromUncertain: true }
  }

  const delta = confirmedCostCents - prevProvisional
  const ins = await tx.query(
    `insert into c2_poc.budget_ledger (idempotency_key, reservation_id, budget_id, kind, spent_delta, meta)
     values ($1,$2,$3,'adjust', $4, $5::jsonb) on conflict (idempotency_key) do nothing returning id`,
    [key, r.id, r.budget_id, delta, JSON.stringify({ adjustmentId, fromState: r.state, previousCharged: prevProvisional, confirmedCostCents, deltaCents: delta, runId })],
  )
  if (!ins.rows.length) return { ok: true, duplicate: true }
  await tx.query(`update c2_poc.budget_accounts set spent_cents = spent_cents + $2 where budget_id=$1`, [r.budget_id, delta])
  await tx.query(`update siso.budgets set used_cents = used_cents + $2 where id=$1`, [r.budget_id, delta])
  await tx.query(`update c2_poc.budget_reservations set charged_cents=$2, updated_at=now() where id=$1`, [r.id, confirmedCostCents])
  return { ok: true, duplicate: false, deltaCents: delta, fromUncertain: false }
}
