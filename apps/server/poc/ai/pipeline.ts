import { eq, sql } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { aiAttempt, aiBudget, aiRun } from './schema.ts'

// T08 の検証対象。実APIではなくモック Provider を使い、
// 障害時の代替切替・送信前再評価・予算再判定・試行別来歴を確認する。

export type MockProvider = {
  id: string
  /** 1回の送信で見込まれる費用（セント）。予約と精算に使う。 */
  costCents: number
  /** モック呼び出し。実APIの代わりで、使用量と成果を返すか、例外で障害を表す。 */
  call: (input: string) => Promise<{ usageUnits: number; result: string }>
}

export type SendPermission = () => Promise<boolean> | boolean

export type PipelineOptions = {
  db: NodePgDatabase<Record<string, never>>
  /** 承認済み候補の優先順。未承認の Provider は決して呼ばない。 */
  approved: MockProvider[]
  /** 送信直前の再評価。AI-H の送信条件再確認に相当する。 */
  maySend: SendPermission
}

export const outcomes = {
  sent: 'sent',
  failed: 'failed',
  rejectedPermission: 'rejected_permission',
  rejectedBudget: 'rejected_budget',
} as const

export function createPipeline(
  db: PipelineOptions['db'],
  initial: { approved: MockProvider[]; maySend: SendPermission },
): PipelineOptions {
  return { db, approved: initial.approved, maySend: initial.maySend }
}

export async function createBudget(options: PipelineOptions, label: string, limitCents: number) {
  const [row] = await options.db.insert(aiBudget).values({ label, limitCents }).returning({ id: aiBudget.id })
  return row!.id
}

export async function startRun(options: PipelineOptions, input: string, budgetId: string) {
  const [row] = await options.db.insert(aiRun).values({ input, budgetId }).returning({ id: aiRun.id })
  return row!.id
}

async function recordAttempt(options: PipelineOptions, runId: string, seq: number, provider: string, outcome: string, usageUnits = 0, costCents = 0) {
  await options.db.insert(aiAttempt).values({ runId, seq, provider, outcome, usageUnits, costCents })
}

/** 予算の原子予約。残り枠が足りない場合は行を返さない（AI-I の予約・精算原子性）。 */
async function reserve(options: PipelineOptions, budgetId: string, costCents: number) {
  const { rows } = await options.db.execute(sql`
    update ${aiBudget}
      set reserved_cents = reserved_cents + ${costCents}
      where id = ${budgetId} and limit_cents - used_cents - reserved_cents >= ${costCents}
      returning reserved_cents
  `)
  return rows.length === 1
}

/** 精算。予約を減らし使用に加算する。失敗時の返却もこれを使う。 */
async function settle(options: PipelineOptions, budgetId: string, costCents: number, charged: boolean) {
  await options.db.execute(sql`
    update ${aiBudget}
      set reserved_cents = reserved_cents - ${costCents},
          used_cents = used_cents + ${charged ? costCents : 0}
      where id = ${budgetId}
  `)
}

export type ExecuteResult = {
  status: 'completed' | 'held'
  attempts: Array<{ seq: number; provider: string; outcome: string; usageUnits: number; costCents: number }>
}

/**
 * Run を実行する。承認済み候補の順に試行し、各送信の直前に予算の再予約と
 * 送信条件の再評価を行う（AI-D16/D19、AI-H の送信直前再判定、AI-I の予算再判定）。
 * 候補が尽きるか拒否された場合は Run を保留（held）にする。
 */
export async function executeRun(options: PipelineOptions, runId: string): Promise<ExecuteResult> {
  const attempts: ExecuteResult['attempts'] = []
  let seq = 0
  for (const provider of options.approved) {
    seq += 1
    // 予算の再判定。予約できない場合は送信しない（Fail-Closed）。
    if (!(await reserve(options, (await budgetOf(options, runId))!, provider.costCents))) {
      await recordAttempt(options, runId, seq, provider.id, outcomes.rejectedBudget)
      attempts.push({ seq, provider: provider.id, outcome: outcomes.rejectedBudget, usageUnits: 0, costCents: 0 })
      await hold(options, runId)
      return { status: 'held', attempts }
    }
    // 送信条件の再評価。拒否なら予約を返却して保留する。
    if (!(await options.maySend())) {
      await settle(options, (await budgetOf(options, runId))!, provider.costCents, false)
      await recordAttempt(options, runId, seq, provider.id, outcomes.rejectedPermission)
      attempts.push({ seq, provider: provider.id, outcome: outcomes.rejectedPermission, usageUnits: 0, costCents: 0 })
      await hold(options, runId)
      return { status: 'held', attempts }
    }
    try {
      const input = await inputOf(options, runId)
      const { usageUnits, result } = await provider.call(input!)
      const budgetId = (await budgetOf(options, runId))!
      await settle(options, budgetId, provider.costCents, true)
      await recordAttempt(options, runId, seq, provider.id, outcomes.sent, usageUnits, provider.costCents)
      attempts.push({ seq, provider: provider.id, outcome: outcomes.sent, usageUnits, costCents: provider.costCents })
      await options.db.update(aiRun).set({ status: 'completed', result }).where(eq(aiRun.id, runId))
      return { status: 'completed', attempts }
    } catch {
      // 一時障害。予約を返却し、次の承認済み候補へ切替える。
      const budgetId = (await budgetOf(options, runId))!
      await settle(options, budgetId, provider.costCents, false)
      await recordAttempt(options, runId, seq, provider.id, outcomes.failed)
      attempts.push({ seq, provider: provider.id, outcome: outcomes.failed, usageUnits: 0, costCents: 0 })
    }
  }
  await hold(options, runId)
  return { status: 'held', attempts }
}

async function hold(options: PipelineOptions, runId: string) {
  await options.db.update(aiRun).set({ status: 'held' }).where(eq(aiRun.id, runId))
}

async function budgetOf(options: PipelineOptions, runId: string) {
  const { rows } = await options.db.execute(sql`select budget_id from ${aiRun} where id = ${runId}`)
  const row = rows[0] as { budget_id?: string } | undefined
  return row?.budget_id ?? undefined
}

async function inputOf(options: PipelineOptions, runId: string) {
  const { rows } = await options.db.execute(sql`select input from ${aiRun} where id = ${runId}`)
  const row = rows[0] as { input?: string } | undefined
  return row?.input ?? undefined
}
