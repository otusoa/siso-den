import type { Task } from 'graphile-worker'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { canRequestOcr, mayRead, type Actor } from '../auth/auth.ts'
import { toPublicManifest } from '../evaluation/manifest.ts'
import { readEvaluation } from '../evaluation/results.ts'
import { usdToReservedCents } from '../evaluation/providers/common.ts'
import { canonicalDigest } from './canon.ts'
import { buildC2FixedInput, buildRequestBodyWithAdapter, pgQueryExecutor, verifyC2FixedInputInDb } from './fixed-input.ts'
import { C2_DEFAULT_DISPATCH_LEASE_MS, C2_DUMMY_BEARER, C2_ESTIMATED_COST_CENTS, C2_MAX_REQUEST_CENTS, C2_PRICE_REVISION, C2_RUN_KIND } from './constants.ts'
import { evaluatePdp, h4OcrEvalDtoSchema, localInspectH5 } from './pdp.ts'
import { guardedFetchSend, type GuardedFetchOptions } from './guarded-fetch.ts'
import { getReservationForRun, transitionCostInTx } from './budget-ledger.ts'
import { evaluateProviderProfile, checkReportedModel, latestProfileRevision, profileBodyToPdpProvider, profileEvalRequestFor, type ProfileRow } from './provider-profile.ts'
import { resolveCurrentRights } from './rights.ts'
import { lockC2Run, withTx, type Queryable } from './tx.ts'

const taskPayloadSchema = z.strictObject({ runId: z.uuid() })

type Visibility = 'member' | 'researcher' | 'owner'
type RunBundle = {
  run_id: string
  run_status: string
  kind: string
  created_by: string
  source_id: string | number
  input_version: number
  original_file_id: string
  budget_id: string | null
  result: string | null
  preview_id: string
  preview_digest: string
  immutable: Record<string, unknown> & {
    sourceId: number; inputVersion: number; ocrRunId: string; altoArtifactId: string; promptVersion: string
    originalFileId: string; originalSha256: string; rawArtifactId: string; rawBodySha256: string; altoBodySha256: string
    payloadDigest: string; requestBodySha256: string; manifestPayloadHash: string
    providerProfileRevisionId: string; profileKey: string; profileRevisionNo: number; policyVersion: string
    purpose: 'ocr_evaluate'; modelId: string; priceRevision: string; estimatedCostCents: number; maxRequestCents: number; endpointOrigin: string
    rightsRevisionIds: string[]; gatewayId: string | null; finalProviderId: string
    budgetId: string; display?: 'markers' | 'outline'; paddingX?: number; paddingY?: number
    h4Dto: Parameters<typeof localInspectH5>[0]
  }
}

export function safeDiagLog(logger: { info?: (obj: unknown, msg?: string) => void } | undefined, code: string, fields: Record<string, unknown> = {}) {
  try { logger?.info?.({ code, ...fields }, code) } catch { /* 診断ログ障害は業務制御に影響させない */ }
}

// SISO_C2_LOCAL_STUB_URL は http://127.0.0.1:<port> のみ許可。未設定・不正値なら null（Fail-Closed）を返す。
export function resolveC2LocalStub(raw = process.env.SISO_C2_LOCAL_STUB_URL): { host: '127.0.0.1'; port: number } | null {
  if (!raw) return null
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || u.username || u.password) return null
    const port = Number(u.port || 80)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host: '127.0.0.1', port }
  } catch {
    return null
  }
}

// 実Provider接続フラグが誤って設定されても有効化せず Fail-Closed で拒否するための判定（C2初期実装では常にfalse相当扱い）
export function isRealProviderFlagRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SISO_C2_REAL_PROVIDER_ENABLED
  return raw !== undefined && raw !== '' && raw.toLowerCase() !== 'false' && raw !== '0'
}

async function appendEvent(tx: PoolClient, attemptId: string, commState: string, costState: string, meta: Record<string, unknown> = {}) {
  // 呼び出し元がロックしたAttempt行に対して連番を採る。
  await tx.query(
    `insert into siso.attempt_transfer_events (attempt_id, event_seq, comm_state, cost_state, meta)
     select $1, coalesce(max(event_seq),0)+1, $2, $3, $4::jsonb from siso.attempt_transfer_events where attempt_id=$1`,
    [attemptId, commState, costState, JSON.stringify(meta)],
  )
}

async function markRunFailed(tx: PoolClient, runId: string, code: string, extra: Record<string, unknown> = {}) {
  await tx.query(
    `update siso.runs set status='failed', finalized_at=now(), result=(coalesce(result,'{}')::jsonb || $2::jsonb)::text
     where id=$1 and status in ('pending','running')`,
    [runId, JSON.stringify({ failureCode: code, ...extra })],
  )
}

async function loadBundle(queryable: Queryable, runId: string): Promise<RunBundle | null> {
  const r = (await queryable.query(
    `select r.id as run_id, r.status as run_status, r.kind, r.created_by, r.source_id, r.input_version, r.original_file_id, r.budget_id, r.result,
            p.id as preview_id, p.preview_digest, p.immutable
     from siso.runs r join siso.evaluation_previews p on p.consumed_run_id = r.id
     where r.id=$1 and r.kind=$2`,
    [runId, C2_RUN_KIND],
  )).rows[0]
  return (r as RunBundle | undefined) ?? null
}

async function recheckAuth(tx: PoolClient, sourceId: number, actorId: string): Promise<boolean> {
  const rows = (await tx.query(
    `select u.id, u.role, u.stopped, s.visibility from siso.auth_user u cross join siso.sources s
     where u.id=$1 and s.id=$2 for share of u, s`,
    [actorId, sourceId],
  )).rows as Array<{ id: string; role: string; stopped: boolean; visibility: Visibility }>
  const row = rows[0]
  if (!row) return false
  const actor: Actor = { id: row.id, role: row.role, stopped: row.stopped }
  return mayRead(actor, row.visibility) && canRequestOcr(actor, row.visibility)
}

async function currentRightsEval(tx: PoolClient, imm: RunBundle['immutable'], pb: ProfileRow['body']) {
  return resolveCurrentRights(
    tx, imm.sourceId, [imm.altoArtifactId],
    {
      purpose: imm.purpose, profileKey: imm.profileKey, finalProviderId: pb.finalProvider.id, gatewayId: pb.gateway?.id || 'none',
      modelId: pb.modelId, processingRegions: pb.finalProvider.processingRegions || [],
      retentionPolicy: pb.finalProvider.retention.inference === 'zero' ? 'zero-retention' : 'limited-retention',
      trainingPolicy: pb.finalProvider.trainingPolicy,
    },
    Date.now(),
  )
}

const sameIds = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i])

function makePdpContext(input: {
  imm: RunBundle['immutable']; rightsEff: Awaited<ReturnType<typeof resolveCurrentRights>>['effective']
  profBody: ProfileRow['body']; h5Outcome: string; authzOk: boolean
}) {
  return {
    policyVersion: input.imm.policyVersion,
    authz: { canView: input.authzOk, canRequestExternalAi: input.authzOk },
    purpose: input.imm.purpose,
    rights: input.rightsEff,
    provider: profileBodyToPdpProvider(input.profBody),
    dataClassification: { confidentiality: 'normal', externalTransfer: input.rightsEff.effect === 'permit' ? 'allowed' : 'unknown', personalData: 'absent' },
    requestedEndpointOrigin: input.profBody.endpointOrigin,
    requestedModel: input.profBody.modelId,
    h5Outcome: input.h5Outcome,
    estimatedCostCents: input.imm.estimatedCostCents,
    priceRevision: input.imm.priceRevision,
    budgetAvailable: true,
    payloadDigest: input.imm.payloadDigest,
    expectedPayloadDigest: input.imm.payloadDigest,
    previewExpired: false,
    evaluatedAtMs: Date.now(),
  }
}

export type ProcessC2Options = {
  pool: Pool
  runId: string
  storageRoot: string
  localStub?: { host: '127.0.0.1'; port: number } | null
  leaseMs?: number
  timeoutMs?: number
  resolver?: (hostname: string) => Promise<string[]>
  signal?: AbortSignal
  logger?: { info?: (obj: unknown, msg?: string) => void }
  realProviderFlagOverride?: boolean
}

export type ProcessC2Result = {
  httpSent: boolean
  code?: string
  commState?: string
  costState?: string
  attemptId?: string
  artifactId?: string
  confirmedArtifact?: boolean
  inFlight?: boolean
  inFlightRetryAfterMs?: number
  recovered?: boolean
  failReason?: string | null
}

// HTTP応答待機中に正当な処理がlease切れで誤回収されないよう、実効leaseは timeoutMs + 5秒 を下限とする
function effectiveLeaseMs(leaseMs?: number, timeoutMs?: number): number {
  const boundedTimeout = Math.min(Math.max(1, timeoutMs ?? 15_000), 300_000)
  return Math.max(leaseMs ?? C2_DEFAULT_DISPATCH_LEASE_MS, boundedTimeout + 5_000)
}

type AttemptRow = { id: string; outcome: string; created_at: Date; result: string | null }

// 旧行は応答記録時刻を使い、それもなければAttempt作成時刻を起点とする。
const settlementDeadlineSql = `coalesce(
  (a.result::jsonb->>'settlementExpiresAt')::timestamptz,
  coalesce((a.result::jsonb->>'completedAt')::timestamptz, a.created_at)
    + $3::double precision * interval '1 millisecond'
)`

// 期限切れの send_pending / dispatch_started を共有規則で回収する（行ロックは呼び出し元Txで取得済みであること）。
// send_pending のみ未送信確定として全額解放し、dispatch_started 以降は unknown + uncertain 保守確保に限定する（0円解放しない）。
async function recoverExpiredAttemptInTx(tx: PoolClient, runId: string, att: AttemptRow, leaseMs: number) {
  const ageMs = Date.now() - new Date(att.created_at).getTime()
  if (att.outcome === 'send_pending') {
    if (ageMs < leaseMs) {
      const retryAfterMs = Math.max(1_000, leaseMs - ageMs)
      return { expired: false as const, result: { httpSent: false, code: 'SEND_PENDING_IN_FLIGHT', inFlight: true, attemptId: att.id, inFlightRetryAfterMs: retryAfterMs } }
    }
    await tx.query(`update siso.attempts set outcome='failed_before_dispatch' where id=$1 and outcome='send_pending'`, [att.id])
    await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'crashed_after_pre_record_before_dispatch_commit' })
    await appendEvent(tx, att.id, 'failed_before_dispatch', 'released', { recovered: true })
    await markRunFailed(tx, runId, 'failed_before_dispatch')
    return { expired: true as const, commState: 'failed_before_dispatch', costState: 'released', result: { httpSent: false, commState: 'failed_before_dispatch', costState: 'released', recovered: true, attemptId: att.id } }
  }
  if (att.outcome === 'dispatch_started') {
    const startedAt = (() => { try { return Date.parse(JSON.parse(att.result ?? '{}').dispatchStartedAt) } catch { return NaN } })()
    const dispatchAge = Number.isFinite(startedAt) ? Date.now() - startedAt : ageMs
    if (dispatchAge < leaseMs) {
      const retryAfterMs = Math.max(1_000, leaseMs - dispatchAge)
      return { expired: false as const, result: { httpSent: false, code: 'DISPATCH_IN_FLIGHT', inFlight: true, attemptId: att.id, inFlightRetryAfterMs: retryAfterMs } }
    }
    await tx.query(`update siso.attempts set outcome='unknown' where id=$1 and outcome='dispatch_started'`, [att.id])
    await transitionCostInTx(tx, { runId, targetCostState: 'uncertain', reason: 'lease_expired_after_dispatch_started' })
    const afterState = (await getReservationForRun(tx, runId))?.state ?? 'uncertain'
    await appendEvent(tx, att.id, 'unknown', afterState, { recovered: true })
    await markRunFailed(tx, runId, 'transfer_unknown', { transferState: 'unknown' })
    return { expired: true as const, commState: 'unknown', costState: afterState, result: { httpSent: false, commState: 'unknown', costState: afterState, recovered: true, attemptId: att.id } }
  }
  if (att.outcome === 'response_received' && (await getReservationForRun(tx, runId))?.state === 'reserved') {
    const { remaining_ms } = (await tx.query<{ remaining_ms: number }>(
      `select (extract(epoch from (${settlementDeadlineSql} - statement_timestamp())) * 1000)::float8 as remaining_ms
       from siso.attempts a where a.id=$1 and a.run_id=$2`,
      [att.id, runId, Math.max(C2_DEFAULT_DISPATCH_LEASE_MS, leaseMs)],
    )).rows[0]!
    if (remaining_ms > 0) {
      return { expired: false as const, result: {
        httpSent: false, code: 'SETTLEMENT_IN_FLIGHT', inFlight: true, attemptId: att.id,
        inFlightRetryAfterMs: Math.max(1_000, Math.ceil(remaining_ms)),
      } }
    }
    const cost = await transitionCostInTx(tx, { runId, targetCostState: 'uncertain', reason: 'response_received_but_settlement_not_completed' })
    if (cost.ok && !cost.duplicate) {
      await appendEvent(tx, att.id, 'response_received', cost.state, { recovered: true })
      await markRunFailed(tx, runId, 'response_or_usage_unconfirmed')
      return { expired: true as const, commState: 'response_received', costState: cost.state, result: {
        httpSent: false, commState: 'response_received', costState: cost.state, recovered: true, attemptId: att.id,
      } }
    }
  }
  return { expired: false as const, result: undefined }
}

// 自分が新規にAttemptを作れない・実行中Attemptが存在する拒否処理では、他Workerの共有予約とRunを変更しない共通ヘルパー。
async function denyNewRunAttemptOnlyInTx(tx: PoolClient, input: { runId: string; modelId: string; reasonCode: string; failureCode: string }) {
  const run = await lockC2Run(tx, input.runId)
  const prior = (await tx.query(`select id, outcome from siso.attempts where run_id=$1 order by seq desc limit 1 for update`, [input.runId])).rows[0] as { id: string; outcome: string } | undefined
  if (prior) return { inserted: false as const, active: ['send_pending', 'dispatch_started', 'response_received'].includes(prior.outcome) }
  if (!run || !['pending', 'running'].includes(run.status)) return { inserted: false as const, active: false }
  const ins = await tx.query(
    `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result) values ($1,1,'c2-local-stub','denied',0,$2::text) returning id`,
    [input.runId, JSON.stringify({ reasonCodes: [input.reasonCode], modelId: input.modelId, commState: 'denied', costState: 'released' })],
  )
  await transitionCostInTx(tx, { runId: input.runId, targetCostState: 'released', reason: input.reasonCode })
  await appendEvent(tx, ins.rows[0].id as string, 'denied', 'released', { reason: input.reasonCode })
  await markRunFailed(tx, input.runId, input.failureCode)
  return { inserted: true as const, active: false }
}

// preflight の条件変化で予約解放する場合も、同時に走った他Workerが既にAttemptを作成・進行させていないことを確認してから行う。
async function releasePreflightIfNoAttemptInTx(tx: PoolClient, runId: string, reason: string) {
  const run = await lockC2Run(tx, runId)
  const prior = (await tx.query(`select id, outcome from siso.attempts where run_id=$1 order by seq desc limit 1 for update`, [runId])).rows[0] as { id: string; outcome: string } | undefined
  if (prior) return { released: false as const, active: ['send_pending', 'dispatch_started', 'response_received'].includes(prior.outcome) }
  if (!run || !['pending', 'running'].includes(run.status)) return { released: false as const, active: false }
  await transitionCostInTx(tx, { runId, targetCostState: 'released', reason })
  await markRunFailed(tx, runId, 'preconditions_changed')
  return { released: true as const, active: false }
}

// C2 Workerの1回実行本体。外部HTTP中はDBトランザクションを保持せず、自動再送・自動Provider切替を行わない。
export async function processC2Run(opts: ProcessC2Options): Promise<ProcessC2Result> {
  const { pool, runId } = opts
  const leaseMs = effectiveLeaseMs(opts.leaseMs, opts.timeoutMs)
  const diag = (code: string, fields: Record<string, unknown> = {}) => safeDiagLog(opts.logger, code, fields)
  diag('c2_worker_enter', { runId })

  // 実Provider有効化フラグの誤設定・ローカルstub未設定は送信前にFail-Closed
  const realFlag = opts.realProviderFlagOverride ?? isRealProviderFlagRequested()
  const localStub = opts.localStub === undefined ? resolveC2LocalStub() : opts.localStub

  // 0. 既存Attemptによる回収判定（再送しない）。lease期間内の実行中Attemptは他Workerで回収しない。
  const priorAction = await withTx(pool, async (tx) => {
    await lockC2Run(tx, runId)
    const bundle = await loadBundle(tx, runId)
    if (!bundle) return { done: true as const, result: { httpSent: false, code: 'RUN_OR_PREVIEW_NOT_FOUND' } }
    const att = (await tx.query(
      `select id, outcome, created_at, result from siso.attempts where run_id=$1 order by seq desc limit 1 for update`, [runId],
    )).rows[0] as AttemptRow | undefined
    if (!att) {
      if (!['pending', 'running'].includes(bundle.run_status)) {
        if (bundle.run_status === 'cancelled') {
          const r = await getReservationForRun(tx, runId)
          if (r && r.state === 'reserved') await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'run_cancelled_before_dispatch' })
        }
        return { done: true as const, result: { httpSent: false, code: `RUN_ALREADY_${bundle.run_status}` } }
      }
      return { done: false as const, bundle }
    }
    const recovered = await recoverExpiredAttemptInTx(tx, runId, att, leaseMs)
    if (recovered.result) return { done: true as const, result: recovered.result }
    if (bundle.run_status === 'running' || bundle.run_status === 'pending') await markRunFailed(tx, runId, 'recovered_terminal_without_success')
    return { done: true as const, result: { httpSent: false, code: 'ALREADY_TERMINAL_ATTEMPT', attemptId: att.id } }
  })
  if (priorAction.done) return priorAction.result
  const bundle = priorAction.bundle
  const imm = bundle.immutable

  if (realFlag || !localStub) {
    const code = realFlag ? 'real_provider_disabled' : 'local_stub_not_configured'
    const out = await withTx(pool, async (tx) => denyNewRunAttemptOnlyInTx(tx, { runId, modelId: imm.modelId, reasonCode: code, failureCode: code }))
    if (!out.inserted) return { httpSent: false, inFlight: out.active, code: out.active ? 'CONCURRENT_ATTEMPT_IN_PROGRESS' : code }
    return { httpSent: false, code, commState: 'denied' }
  }

  // 1. 初回preflight（DB内で再認可・固定入力ハッシュ・Profile/Rights最新版・価格・PDPを再確認）
  const preflight = await withTx(pool, async (tx) => {
    const run = await lockC2Run(tx, runId)
    if (!run || !['pending', 'running'].includes(run.status)) {
      return { ok: false as const, result: { httpSent: false, code: 'RUN_NOT_ACTIVE' } }
    }
    const authOk = await recheckAuth(tx, imm.sourceId, bundle.created_by)
    if (!authOk) {
      const denied = await denyNewRunAttemptOnlyInTx(tx, { runId, modelId: imm.modelId, reasonCode: 'auth_revoked', failureCode: 'permission_denied' })
      if (!denied.inserted) return { ok: false as const, result: { httpSent: false, inFlight: denied.active, code: denied.active ? 'CONCURRENT_ATTEMPT_IN_PROGRESS' : 'permission_denied' } }
      return { ok: false as const, result: { httpSent: false, code: 'permission_denied', commState: 'denied' } }
    }
    const prof = await latestProfileRevision(tx, imm.profileKey)
    if (!prof || prof.id !== imm.providerProfileRevisionId) {
      const rel = await releasePreflightIfNoAttemptInTx(tx, runId, 'profile_revision_changed')
      if (!rel.released) return { ok: false as const, result: { httpSent: false, inFlight: rel.active, code: 'concurrent_attempt_active' } }
      return { ok: false as const, result: { httpSent: false, code: 'profile_revision_changed' } }
    }
    const pb = prof.body
    const rights = await currentRightsEval(tx, imm, pb)
    const dto = h4OcrEvalDtoSchema.parse(imm.h4Dto)
    const hashesOk = await verifyC2FixedInputInDb(tx, { ...imm, h4Dto: dto }, pb)
    const profOk = evaluateProviderProfile(prof, profileEvalRequestFor(pb, imm.purpose), Date.now()).allowed
    const pdp = evaluatePdp(makePdpContext({ imm, rightsEff: rights.effective, profBody: pb, h5Outcome: localInspectH5(dto).outcome, authzOk: true }))
    const priceOk = imm.priceRevision === C2_PRICE_REVISION && imm.estimatedCostCents === C2_ESTIMATED_COST_CENTS && imm.maxRequestCents === C2_MAX_REQUEST_CENTS
    if (!hashesOk || !profOk || !sameIds(rights.currentRevisionIds, imm.rightsRevisionIds) || !pdp.allowed || !priceOk) {
      const rel = await releasePreflightIfNoAttemptInTx(tx, runId, 'version_or_policy_changed_at_worker')
      if (!rel.released) return { ok: false as const, result: { httpSent: false, inFlight: rel.active, code: 'concurrent_attempt_active' } }
      return { ok: false as const, result: { httpSent: false, code: 'preconditions_changed', commState: 'denied' } }
    }
    return { ok: true as const, dto, profBody: pb }
  })
  if (!preflight.ok) return preflight.result

  const url = `${imm.endpointOrigin}/inference/openai/v1/chat/completions`
  const requestBody = buildRequestBodyWithAdapter(preflight.dto, preflight.profBody)
  const expected: GuardedFetchOptions['expected'] = {
    endpointOrigin: imm.endpointOrigin, endpointPath: '/inference/openai/v1/chat/completions', requestBodySha256: imm.requestBodySha256,
    modelId: imm.modelId, providerProfileRevisionId: imm.providerProfileRevisionId, gatewayId: imm.gatewayId, finalProviderId: imm.finalProviderId,
    rightsRevisionIds: imm.rightsRevisionIds, policyVersion: imm.policyVersion, previewId: bundle.preview_id, previewDigest: bundle.preview_digest,
    payloadDigest: imm.payloadDigest, estimatedCostCents: imm.estimatedCostCents,
  }

  const policyEval: GuardedFetchOptions['policyEval'] = async () => withTx(pool, async (tx) => {
    const authOk = await recheckAuth(tx, imm.sourceId, bundle.created_by)
    const prof = await latestProfileRevision(tx, imm.profileKey)
    const rights = await currentRightsEval(tx, imm, preflight.profBody)
    if (!prof || prof.id !== imm.providerProfileRevisionId || !sameIds(rights.currentRevisionIds, imm.rightsRevisionIds)) {
      return { allowed: false, outcomeKind: 'version_changed', reasons: ['REVISION_CHANGED'], policyVersion: imm.policyVersion }
    }
    return evaluatePdp(makePdpContext({
      imm, rightsEff: rights.effective, profBody: preflight.profBody,
      h5Outcome: localInspectH5(preflight.dto).outcome, authzOk: authOk,
    }))
  })

  const g = await guardedFetchSend({
    pool, runId, previewId: bundle.preview_id, method: 'POST', url,
    headers: { Authorization: `Bearer ${C2_DUMMY_BEARER}`, 'Content-Type': 'application/json' },
    body: requestBody, expected, apiKey: C2_DUMMY_BEARER, localStub,
    timeoutMs: opts.timeoutMs, signal: opts.signal, resolver: opts.resolver, policyEval,
    settlementLeaseMs: Math.max(C2_DEFAULT_DISPATCH_LEASE_MS, leaseMs),
    preAuthCheck: async (tx) => recheckAuth(tx, imm.sourceId, bundle.created_by),
  })

  if (!g.ok) {
    // 他WorkerのAttempt・共有予約に関わる非干渉結果では、予約解放やRun失敗化を一切行わない
    if (g.nonInterfering) {
      return { httpSent: g.httpSent, inFlight: Boolean(g.inFlight), code: g.code, attemptId: g.attemptId }
    }
    return { httpSent: g.httpSent, commState: g.commState || 'denied', costState: g.costState, code: g.code, attemptId: g.attemptId }
  }

  // 2. 応答検証（応答model照合・Usage・所見JSON）。Workerは再送せず1回のみ評価する。
  let json: { model?: unknown; usage?: Record<string, number>; choices?: Array<{ message?: { content?: unknown } }> } | null = null
  try { json = JSON.parse(g.bodyText || '') } catch { json = null }
  const pb = preflight.profBody
  const modelCheck = checkReportedModel(pb, json?.model)
  const usage = json?.usage || {}
  const validUsage = Number.isFinite(usage.prompt_tokens) && Number(usage.prompt_tokens) >= 0 && Number.isFinite(usage.completion_tokens) && Number(usage.completion_tokens) >= 0
  const chargedCents = Number.isFinite(usage.cost) && Number(usage.cost) >= 0
    ? usdToReservedCents(Number(usage.cost))
    : (validUsage ? C2_ESTIMATED_COST_CENTS : 0)
  const content = json?.choices?.[0]?.message?.content ?? ''
  const evaluation = readEvaluation(typeof content === 'string' ? content : '', preflight.dto.regions)
  const validEvaluation = evaluation.length > 0 && evaluation.every(r => r.state === 'evaluated')

  // 成果確定用に公開Manifestを原典・ALTOから再構成し、Preview時の manifestPayloadHash と完全一致することを確認する
  let publicManifest: ReturnType<typeof toPublicManifest> | null = null
  try {
    const rebuilt = await buildC2FixedInput(pgQueryExecutor(pool), {
      sourceId: imm.sourceId, inputVersion: imm.inputVersion, ocrRunId: imm.ocrRunId, altoArtifactId: imm.altoArtifactId,
      targets: (imm as unknown as { regionsSpec: Array<{ id?: string; page: number; lineId?: string; rect?: [number, number, number, number] }> }).regionsSpec,
      display: imm.display ?? 'markers',
      paddingX: imm.paddingX ?? 24,
      paddingY: imm.paddingY ?? 12,
      budgetId: bundle.budget_id || imm.budgetId,
    }, { storageRoot: opts.storageRoot }, pb)
    if (rebuilt.manifestPayloadHash === imm.manifestPayloadHash && canonicalDigest(rebuilt.dto) === imm.payloadDigest) {
      publicManifest = rebuilt.publicManifest
    }
  } catch { publicManifest = null }

  const completion = await withTx(pool, async (tx) => {
    const run = await lockC2Run(tx, runId)
    const authStillOk = await recheckAuth(tx, imm.sourceId, bundle.created_by)
    const attRow = (await tx.query(`select outcome, result from siso.attempts where id=$1 and run_id=$2 for update`, [g.attemptId, runId])).rows[0] as { outcome: string; result: string | null } | undefined
    const attLease = (() => { try { return JSON.parse(attRow?.result ?? '{}').leaseToken } catch { return undefined } })()
    if (attRow?.outcome !== 'response_received' || !g.leaseToken || attLease !== g.leaseToken) return { alreadySettled: true, confirmedArtifact: false, code: 'lease_lost' }

    const resStateBefore = (await getReservationForRun(tx, runId))?.state
    if (resStateBefore !== 'reserved') return { alreadySettled: true, confirmedArtifact: false }

    const failReason = !modelCheck.ok ? 'response_model_mismatch'
      : !publicManifest ? 'manifest_mismatch_after_response'
        : (!validUsage || !validEvaluation ? 'invalid_or_missing_usage_or_result'
          : (chargedCents > imm.maxRequestCents ? 'request_cost_exceeded' : (!authStillOk ? 'permission_revoked' : (!run || !['running', 'pending'].includes(run.status) ? 'run_not_active' : null))))

    const t = await transitionCostInTx(tx, { runId, targetCostState: 'settled', chargedCents, reason: failReason || 'success' })
    if (!t.ok || t.duplicate) return { alreadySettled: true, confirmedArtifact: false }

    const usageUnits = Number(usage.total_tokens) || Number(usage.prompt_tokens || 0) + Number(usage.completion_tokens || 0)
    await tx.query(
      `update siso.attempts set outcome='response_received', usage_units=$2, cost_cents=$3, result=(coalesce(result,'{}')::jsonb || $4::jsonb)::text where id=$1 and result::jsonb->>'leaseToken'=$5`,
      [g.attemptId, usageUnits, chargedCents, JSON.stringify({
        commState: 'response_received', costState: 'settled', httpStatus: g.statusCode, providerRequestId: g.requestId,
        modelCheck: modelCheck.code, modelId: pb.modelId, promptVersion: imm.promptVersion, chargedCents, requestBodySha256: g.requestBodySha256,
      }), g.leaseToken],
    )

    if (failReason || !publicManifest) {
      await appendEvent(tx, g.attemptId!, 'response_received', 'settled', { policyOrRunFailure: failReason, chargedCents })
      await markRunFailed(tx, runId, failReason || 'manifest_mismatch')
      return { confirmedArtifact: false, failReason, chargedCents, attemptId: g.attemptId }
    }

    // 既存の C1 評価成果と同じ body 構造（+ transferProvenance）で追記し、元のOCR raw/ALTOは更新しない
    const coverage = {
      targeted: publicManifest.regions.length,
      evaluated: evaluation.filter(region => region.state === 'evaluated').length,
      unreadable: evaluation.filter(region => region.findings.some(item => item.kind === 'unreadable')).length,
      notRun: evaluation.filter(region => region.state === 'not_run').length,
      invalid: evaluation.filter(region => region.state === 'invalid_response').length,
    }
    await tx.query('select pg_advisory_xact_lock(73901, hashtext($1::text))', [`${imm.sourceId}:${imm.inputVersion}`])
    const existing = (await tx.query<{ id: string }>(
      `select id from siso.artifacts where run_id=$1 and kind='ocr_evaluation' order by seq limit 1`, [runId],
    )).rows[0]
    const artifactId = existing?.id ?? (await tx.query<{ id: string }>(
      `insert into siso.artifacts (source_id, output_version, seq, kind, body, run_id, adopted)
       select $1,$2, coalesce(max(seq),0)+1, 'ocr_evaluation', $3::jsonb, $4, false from siso.artifacts where source_id=$1 and output_version=$2 returning id`,
      [imm.sourceId, imm.inputVersion, JSON.stringify({
        manifest: publicManifest,
        transferId: bundle.preview_id,
        coordinateBasis: 'rendered_page_pixels',
        regions: evaluation,
        coverage,
        transferProvenance: {
          previewId: bundle.preview_id, previewDigest: bundle.preview_digest, attemptId: g.attemptId,
          payloadDigest: imm.payloadDigest, requestBodySha256: g.requestBodySha256,
          rightsRevisionIds: imm.rightsRevisionIds, providerProfileRevisionId: imm.providerProfileRevisionId, profileRevisionNo: imm.profileRevisionNo,
          gatewayId: imm.gatewayId, finalProviderId: imm.finalProviderId, modelId: imm.modelId, policyVersion: imm.policyVersion,
          providerRequestId: g.requestId, chargedCents, priceRevision: imm.priceRevision,
        },
      }), runId],
    )).rows[0]!.id
    await appendEvent(tx, g.attemptId!, 'response_received', 'settled', { artifactId, usageUnits })
    await tx.query(
      `update siso.runs set status='succeeded', finalized_at=now(), result=(coalesce(result,'{}')::jsonb || $2::jsonb)::text where id=$1`,
      [runId, JSON.stringify({ artifactId, attemptId: g.attemptId, previewId: bundle.preview_id, previewDigest: bundle.preview_digest })],
    )
    return { confirmedArtifact: true, artifactId, chargedCents, attemptId: g.attemptId }
  })

  diag('c2_worker_completed', { runId, confirmed: completion.confirmedArtifact })
  return { httpSent: true, commState: 'response_received', ...completion }
}

// Run行を保持したまま、送信開始の有無に応じて予約を処理する。
async function releaseC2ReservationForCancelledRunInTx(tx: PoolClient, runId: string) {
  const attempts = await tx.query<{ outcome: string }>(
    `select id, outcome from siso.attempts where run_id=$1 order by seq for update`, [runId],
  )
  const res = await getReservationForRun(tx, runId)
  if (res?.state !== 'reserved') return
  const started = attempts.rows.some(({ outcome }) => ['dispatch_started', 'response_received', 'unknown'].includes(outcome))
  const transition = await transitionCostInTx(tx, {
    runId,
    targetCostState: started ? 'uncertain' : 'released',
    reason: started ? 'cancelled_after_dispatch_started' : 'run_cancelled_unsent',
  })
  if (!transition.ok) throw new Error(transition.code)
}

export async function releaseC2ReservationForCancelledRun(pool: Pool, runId: string): Promise<void> {
  await withTx(pool, async (tx) => {
    if ((await lockC2Run(tx, runId))?.status === 'cancelled') {
      await releaseC2ReservationForCancelledRunInTx(tx, runId)
    }
  })
}

export async function cancelC2Run(pool: Pool, runId: string): Promise<boolean> {
  return withTx(pool, async (tx) => {
    const run = await lockC2Run(tx, runId)
    if (!run || !['pending', 'running', 'cancelled'].includes(run.status)) return false
    if (run.status !== 'cancelled') {
      await tx.query(`update siso.runs set status='cancelled', finalized_at=now() where id=$1`, [runId])
    }
    await releaseC2ReservationForCancelledRunInTx(tx, runId)
    return true
  })
}

// 期限切れleaseの定期回収。SQLのcreated_atカットオフは必要条件の絞り込みに留め、各行のロックTx内で正確な経過時間を再判定する。
// 1 Attemptごとに独立Txで処理し、行ロック＋outcome CAS＋予約CAS／冪等キーにより、重複回収や通常Workerとの同時実行でも一度だけ遷移する。
export async function reapExpiredC2Leases(
  pool: Pool,
  options: { leaseMs?: number; timeoutMs?: number; limit?: number } = {},
): Promise<{ reaped: Array<{ attemptId: string; runId: string; fromOutcome: string; toOutcome: string; costState: string }>; errors: number }> {
  const leaseMs = effectiveLeaseMs(options.leaseMs, options.timeoutMs)
  const limit = Math.min(Math.max(1, options.limit ?? 20), 200)
  const cutoff = new Date(Date.now() - leaseMs)
  const candidates = (await pool.query(
    `select a.id, a.run_id from siso.attempts a
     where (a.outcome in ('send_pending', 'dispatch_started') and a.created_at < $1)
        or (a.outcome = 'response_received' and ${settlementDeadlineSql} < statement_timestamp()
            and exists (select 1 from siso.budget_reservations r where r.run_id=a.run_id and r.state='reserved'))
     order by a.created_at asc limit $2`,
    [cutoff, limit, Math.max(C2_DEFAULT_DISPATCH_LEASE_MS, leaseMs)],
  )).rows as Array<{ id: string; run_id: string }>

  const reaped: Array<{ attemptId: string; runId: string; fromOutcome: string; toOutcome: string; costState: string }> = []
  let errors = 0
  for (const c of candidates) {
    try {
      const one = await withTx(pool, async (tx) => {
        if (!await lockC2Run(tx, c.run_id)) return null
        const att = (await tx.query(
          `select id, outcome, created_at, result from siso.attempts where id=$1 and run_id=$2 for update`, [c.id, c.run_id],
        )).rows[0] as AttemptRow | undefined
        if (!att) return null
        const fromOutcome = att.outcome
        const r = await recoverExpiredAttemptInTx(tx, c.run_id, att, leaseMs)
        if (!r.expired) return null
        return { attemptId: att.id, runId: c.run_id, fromOutcome, toOutcome: r.commState, costState: r.costState }
      })
      if (one) reaped.push(one)
    } catch {
      errors += 1
    }
  }
  return { reaped, errors }
}

// Graphile Worker Task（'c2:transfer'）ファクトリ。C1の 'ocr:evaluate' Task とは分離する。
export function createC2TransferTask(options: Omit<ProcessC2Options, 'runId'> & { localStub?: { host: '127.0.0.1'; port: number } | null }): Task {
  return async (payload, helpers) => {
    const parsed = taskPayloadSchema.safeParse(payload)
    if (!parsed.success) throw new Error('c2_transfer_invalid_payload')
    const result = await processC2Run({ ...options, runId: parsed.data.runId })
    if (result.inFlight) {
      // 他Workerが所有するleaseへ干渉せず、かつジョブだけを残さないよう lease 失効後の確認ジョブを1件だけ積む。
      // jobKey をRun単位で固定し preserve_run_at にすることで、重複スケジュールは同一行に集約され蓄積しない（既存の登録キー c2-transfer:<previewId> とも衝突しない）。
      // 万一重複実行されても、Run終了後の確認ジョブは processC2Run 冒頭の終了判定でHTTP送信・予約変更をせず終了する。
      const rawDelay = result.inFlightRetryAfterMs ?? effectiveLeaseMs(options.leaseMs, options.timeoutMs)
      const delayMs = Math.min(Math.max(1_000, rawDelay), 60_000)
      await helpers.addJob('c2:transfer', { runId: parsed.data.runId }, {
        runAt: new Date(Date.now() + delayMs),
        jobKey: `c2-transfer-followup:${parsed.data.runId}`,
        jobKeyMode: 'preserve_run_at',
        maxAttempts: 3,
      })
      helpers.logger.info(`c2:transfer deferred post-lease recheck scheduled (delayMs=${delayMs})`)
      return
    }
    helpers.logger.debug(`c2:transfer finished comm=${result.commState ?? 'none'} httpSent=${result.httpSent}`)
  }
}

// 定期lease回収用のcron Task（payloadはGraphileの _cron メタデータを含むため参照しない）。HTTP送信は一切行わない。
export function createC2ReapLeasesTask(options: { pool: Pool; leaseMs?: number; timeoutMs?: number }): Task {
  return async (_payload, helpers) => {
    try {
      const r = await reapExpiredC2Leases(options.pool, { leaseMs: options.leaseMs, timeoutMs: options.timeoutMs, limit: 50 })
      if (r.reaped.length > 0 || r.errors > 0) helpers.logger.info(`c2:reap-leases reaped=${r.reaped.length} errors=${r.errors}`)
    } catch {
      helpers.logger.error('c2:reap-leases scan failed')
    }
  }
}
