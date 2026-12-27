import { eq, sql, type SQLWrapper } from 'drizzle-orm'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { aiArtifact, aiAttempt, aiBudget, aiRun } from './schema.ts'

// T08・T09 の検証対象。実APIではなくモック Provider を使い、
// 障害時の代替切替・送信前再評価・予算再判定・試行別来歴（T08）、
// 入力版固定・旧成果の非上書き・外部結果不明の照合・DB確定失敗後の再送抑制（T09）を確認する。

export type MockCallResult =
  | { usageUnits: number; result: string }
  | { unknown: true }

export type MockProvider = {
  id: string
  /** 1回の送信で見込まされる費用（セント）。予約と精算に使う。 */
  costCents: number
  /** モック呼び出し。実APIの代わりで、使用量と成果を返すか、unknown で結果不明を表す。例外は一時障害。 */
  call: (input: string) => Promise<MockCallResult>
  /** 結果不明の試行を後から照合する。succeeded は成果あり、lost は成果なし。 */
  reconcile?: () => Promise<'succeeded' | 'lost'>
}

export type SendPermission = () => Promise<boolean> | boolean

export type PipelineOptions = {
  db: NodePgDatabase<Record<string, never>>
  /** 承認済み候補の優先順。未承認の Provider は決して呼ばない。 */
  approved: MockProvider[]
  /** 送信直前の再評価。AI-H の送信条件再確認に相当する。 */
  maySend: SendPermission
  /** true を返す間、Run の完了確定だけを失敗させる。DB確定失敗の再現用。 */
  failRunCompletion?: () => boolean
}

export const outcomes = {
  sent: 'sent',
  failed: 'failed',
  unknown: 'unknown',
  reconciledSucceeded: 'reconciled_succeeded',
  reconciledLost: 'reconciled_lost',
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

/** Run を開始する。inputVersion はこの時点で固定し、以降の入力変化を受け付けない（AI-G の具体版）。 */
export async function startRun(options: PipelineOptions, input: string, budgetId: string, inputVersion = 1) {
  const [row] = await options.db.insert(aiRun).values({ input, budgetId, inputVersion }).returning({ id: aiRun.id })
  return row!.id
}

async function recordAttempt(options: PipelineOptions, runId: string, seq: number, provider: string, outcome: string, usageUnits = 0, costCents = 0, result?: string) {
  await options.db.insert(aiAttempt).values({ runId, seq, provider, outcome, usageUnits, costCents, result: result ?? null })
}

/** 予算の原子予約。残り枠が足りない場合は行を返さない（AI-I の予約・精算原子性）。 */
async function reserve(options: Pick<PipelineOptions, 'db'>, budgetId: string, costCents: number, table: SQLWrapper) {
  const { rows } = await options.db.execute(sql`
    update ${table}
      set reserved_cents = reserved_cents + ${costCents}
      where id = ${budgetId} and limit_cents - used_cents - reserved_cents >= ${costCents}
      returning reserved_cents
  `)
  return rows.length === 1
}

/** 精算。予約を減らし使用に加算する。失敗時の返却もこれを使う。 */
export async function settle(options: Pick<PipelineOptions, 'db'>, budgetId: string, costCents: number, charged: boolean, table: SQLWrapper = aiBudget) {
  await options.db.execute(sql`
    update ${table}
      set reserved_cents = reserved_cents - ${costCents},
          used_cents = used_cents + ${charged ? costCents : 0}
      where id = ${budgetId}
  `)
}

export async function authorizeReservedSend<T extends string | boolean>(
  options: Pick<PipelineOptions, 'db'>, budgetId: string, costCents: number,
  maySend: () => Promise<T> | T, table: SQLWrapper = aiBudget,
) {
  if (!await reserve(options, budgetId, costCents, table)) return { rejection: outcomes.rejectedBudget } as const
  const permission = await maySend()
  if (!permission) {
    await settle(options, budgetId, costCents, false, table)
    return { rejection: outcomes.rejectedPermission } as const
  }
  return { permission } as const
}

/** 成果を入力版ごとの連番で追記する。旧成果は更新も削除もしない（AI-G の元成果物非上書き）。 */
async function appendArtifact(options: PipelineOptions, runId: string, inputVersion: number, body: string) {
  await options.db.execute(sql`
    insert into ${aiArtifact} (run_id, input_version, seq, body)
      values (${runId}, ${inputVersion},
        (select coalesce(max(seq), 0) + 1 from ${aiArtifact} where input_version = ${inputVersion}),
        ${body})
  `)
}

export type ExecuteResult = {
  status: 'completed' | 'held'
  attempts: Array<{ seq: number; provider: string; outcome: string; usageUnits: number; costCents: number }>
}

type PriorAttempt = { seq: number; provider: string; outcome: string; usage_units: number; cost_cents: number; result: string | null }

async function attemptsOf(options: PipelineOptions, runId: string) {
  const { rows } = await options.db.execute(
    sql`select seq, provider, outcome, usage_units, cost_cents, result from ${aiAttempt} where run_id = ${runId} order by seq`,
  )
  return rows as unknown as PriorAttempt[]
}

async function runState(options: PipelineOptions, runId: string) {
  const { rows } = await options.db.execute(
    sql`select input, input_version, budget_id, status, result from ${aiRun} where id = ${runId}`,
  )
  return rows[0] as { input: string; input_version: number; budget_id: string; status: string; result: string | null } | undefined
}

async function completeRun(options: PipelineOptions, runId: string, result: string) {
  if (options.failRunCompletion?.()) throw new Error('DB確定失敗の再現')
  await options.db.update(aiRun).set({ status: 'completed', result }).where(eq(aiRun.id, runId))
}

async function hold(options: PipelineOptions, runId: string) {
  await options.db.update(aiRun).set({ status: 'held' }).where(eq(aiRun.id, runId))
}

/**
 * Run を実行する。承認済み候補の順に試行し、各送信の直前に予算の再予約と
 * 送信条件の再評価を行う（AI-D16/D19、AI-H の送信直前再判定、AI-I の予算再判定）。
 *
 * T09 の追加分:
 * - 前回の試行が結果不明（unknown）なら、再送信せず照合を優先する。
 * - 送信済み（sent）で Run の確定だけ失敗していた場合は、再送信せず記録済みの成果で確定する。
 * - 候補が尽きるか拒否された場合は Run を保留（held）にする。
 */
export async function executeRun(options: PipelineOptions, runId: string): Promise<ExecuteResult> {
  const state = await runState(options, runId)
  if (!state) throw new Error('Run が見つかりません')
  const prior = await attemptsOf(options, runId)
  let seq = prior.at(-1)?.seq ?? 0
  const toReport = (list: PriorAttempt[]) => list.map((a) => ({ seq: a.seq, provider: a.provider, outcome: a.outcome, usageUnits: a.usage_units, costCents: a.cost_cents }))

  // DB確定失敗後の再開: 送信済みの成果があるなら再送信も再精算もしない（INT-C の二重投入抑制）。
  const sentBefore = prior.find((a) => a.outcome === outcomes.sent && a.result !== null)
  if (sentBefore) {
    await completeRun(options, runId, sentBefore.result!)
    return { status: 'completed', attempts: toReport(prior) }
  }

  // 外部結果不明の再開: 照合を優先し、結果が判明するまで再送信しない。
  const unknownBefore = prior.find((a) => a.outcome === outcomes.unknown)
  if (unknownBefore) {
    const provider = options.approved.find((p) => p.id === unknownBefore.provider)
    const reconciled = await provider?.reconcile?.()
    seq += 1
    if (reconciled === 'succeeded') {
      await settle(options, state.budget_id, unknownBefore.cost_cents, true)
      await recordAttempt(options, runId, seq, unknownBefore.provider, outcomes.reconciledSucceeded, unknownBefore.usage_units, 0)
      const result = `照合済み成果 (${unknownBefore.provider})`
      await appendArtifact(options, runId, state.input_version, result)
      await completeRun(options, runId, result)
      prior.push({ ...unknownBefore, seq, outcome: outcomes.reconciledSucceeded })
      return { status: 'completed', attempts: toReport(prior) }
    }
    // lost か reconcile 不能なら、失敗扱いとして予約を返却し次の候補へ進む。
    await settle(options, state.budget_id, unknownBefore.cost_cents, false)
    await recordAttempt(options, runId, seq, unknownBefore.provider, reconciled === 'lost' ? outcomes.reconciledLost : outcomes.failed)
    prior.push({ ...unknownBefore, seq, outcome: reconciled === 'lost' ? outcomes.reconciledLost : outcomes.failed })
  }

  const start = options.approved.findIndex((p) => p.id === (unknownBefore?.provider ?? prior.at(-1)?.provider)) + 1
  for (const provider of options.approved.slice(start)) {
    seq += 1
    const authorization = await authorizeReservedSend(options, state.budget_id, provider.costCents, () => options.maySend())
    if (authorization.rejection) {
      const outcome = authorization.rejection
      await recordAttempt(options, runId, seq, provider.id, outcome)
      prior.push({ seq, provider: provider.id, outcome, usage_units: 0, cost_cents: 0, result: null })
      await hold(options, runId)
      return { status: 'held', attempts: toReport(prior) }
    }
    // 例外は Provider 的一時障害だけを表す。DB確定失敗は障害扱いにしない。
    let response: MockCallResult | undefined
    try {
      response = await provider.call(state.input)
    } catch {
      // 一時障害。予約を返却し、次の承認済み候補へ切替える。
      await settle(options, state.budget_id, provider.costCents, false)
      await recordAttempt(options, runId, seq, provider.id, outcomes.failed)
      prior.push({ seq, provider: provider.id, outcome: outcomes.failed, usage_units: 0, cost_cents: 0, result: null })
      continue
    }
    if (response && 'unknown' in response) {
      // 結果不明。予約は保持し（費用不明の保持）、照合を待って保留する。
      await recordAttempt(options, runId, seq, provider.id, outcomes.unknown, 0, provider.costCents)
      prior.push({ seq, provider: provider.id, outcome: outcomes.unknown, usage_units: 0, cost_cents: provider.costCents, result: null })
      await hold(options, runId)
      return { status: 'held', attempts: toReport(prior) }
    }
    const { usageUnits, result } = response
    await settle(options, state.budget_id, provider.costCents, true)
    await recordAttempt(options, runId, seq, provider.id, outcomes.sent, usageUnits, provider.costCents, result)
    await appendArtifact(options, runId, state.input_version, result)
    // DB確定失敗はここで伝播させる。送信済みの記録が残るため、再開時に再送しない。
    await completeRun(options, runId, result)
    prior.push({ seq, provider: provider.id, outcome: outcomes.sent, usage_units: usageUnits, cost_cents: provider.costCents, result })
    return { status: 'completed', attempts: toReport(prior) }
  }
  await hold(options, runId)
  return { status: 'held', attempts: toReport(prior) }
}
