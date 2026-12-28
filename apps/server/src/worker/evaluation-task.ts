import { drizzle } from 'drizzle-orm/node-postgres'
import type { Task } from 'graphile-worker'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { canRequestOcr, type Actor } from '../auth/auth.ts'
import { budgets } from '../db/schema.ts'
import { inputManifestSchema, payloadFor, sha256Hex, toPublicManifest, verifyManifestIntegrity, type InputManifest } from '../evaluation/manifest.ts'
import { readEvaluation } from '../evaluation/results.ts'
import { authorizeReservedSend, outcomes, settle } from '../../poc/ai/pipeline.ts'
import type { BudgetHooks } from '../evaluation/providers/types.ts'

const payloadSchema = z.strictObject({ runId: z.uuid() })
type Visibility = Parameters<typeof canRequestOcr>[1]
type RunRow = { id: string; source_id: number; input_version: number; created_by: string; status: string; result: string | null }

// OCR-QA-08 拡張: 既存モックの戻り値（{usageUnits, result} / {unknown:true}）に加え、
// 実Provider向けに確定的な事前拒否（{failed:true, ambiguous:false}）と来歴メタデータを返せるようにする。
export type EvaluationCallResult =
  | { usageUnits: number; result: string; chargedCostCents?: number; meta?: Record<string, unknown> }
  | { unknown: true; meta?: Record<string, unknown> }
  | { failed: true; reason: string; ambiguous?: boolean; chargedCostCents?: number; meta?: Record<string, unknown> }

export type EvaluationMockBoundary = {
  id: string
  version: string
  costCents: number
  maySend: (request: {
    provider: string; purpose: 'ocr_evaluate'; payload: string; sourceId?: number; expectedPayloadHash?: string
  }) => Promise<string | false>
  call: (payload: string, transferId: string, signal?: AbortSignal) => Promise<EvaluationCallResult>
  reconcile: (transferId: string) => Promise<EvaluationCallResult | 'lost'>
  // 実Provider用の任意拡張（未指定なら従来のQA-07モック経路と完全に同じ挙動）
  estimateCostCents?: (payload: string) => number
  budgetHooks?: BudgetHooks
}

type PreparedRun = {
  transferId: string
  manifest: InputManifest
  reconcile: boolean
  rightsVersion?: string
  estimateCents: number
}

async function transaction<T>(pool: Pool, operation: (tx: PoolClient) => Promise<T>) {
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

async function authorization(tx: PoolClient, sourceId: number, actorId: string) {
  const { rows } = await tx.query<Actor & { visibility: Visibility }>(
    `select u.id, u.role, u.stopped, s.visibility
     from siso.auth_user u cross join siso.sources s
     where u.id = $1 and s.id = $2 for share of u, s`,
    [actorId, sourceId],
  )
  return rows[0]
}

async function lockRun(tx: PoolClient, id: string) {
  const { rows } = await tx.query<RunRow>(
    "select id, source_id, input_version, created_by, status, result from siso.runs where id = $1 and kind = 'ocr_evaluate' for update",
    [id],
  )
  return rows[0]
}

function readManifest(run: RunRow): InputManifest {
  if (!run.result) throw new Error('manifest_missing')
  return inputManifestSchema.parse(JSON.parse(run.result))
}

async function endRun(tx: PoolClient, id: string, status: string, reason: string | null = null): Promise<undefined> {
  // 成果がない終了時にも、履歴を元のOCR・ALTOに結び付ける識別子だけを残す。
  await tx.query(
    `update siso.runs set status = $2, finalized_at = now(),
       result = case when $3::text is not null and left(result, 1) = '{' then
         jsonb_build_object('ocrRunId', result::jsonb->'ocrRunId', 'altoArtifactId', result::jsonb->'altoArtifactId',
           'promptVersion', result::jsonb->'promptVersion', 'failureCode', $3::text)::text
       else $3::text end
     where id = $1`,
    [id, status, reason],
  )
  return undefined
}

async function appendEvaluationArtifact(tx: PoolClient, sourceId: number, version: number, body: unknown, runId: string) {
  await tx.query('select pg_advisory_xact_lock(73901, hashtext($1::text))', [`${sourceId}:${version}`])
  await tx.query(
    `insert into siso.artifacts (id, source_id, output_version, seq, kind, body, run_id, adopted)
     select gen_random_uuid(), $1, $2, coalesce(max(seq), 0) + 1, 'ocr_evaluation', $3::jsonb, $4, false
     from siso.artifacts where source_id = $1 and output_version = $2`,
    [sourceId, version, JSON.stringify(body), runId],
  )
}

// 実Provider用のAttempt更新と予算精算。Attemptの result 列には来歴メタデータ（トークン数・実費・request ID等）のみをJSONマージし、
// 送信ペイロード・画像Base64・APIキーは一切書き込まない。
async function settleRealAttempt(
  tx: PoolClient,
  budgetHooks: BudgetHooks,
  transferId: string,
  args: { outcome: string; usageUnits: number; costCentsParam: number | null; meta?: Record<string, unknown>; reservedForSettle?: number },
) {
  const metaJson = args.meta ? JSON.stringify(args.meta) : null
  const { rows: [updated] } = await tx.query<{ reserved_cents: number }>(
    `with old as (
       select id, cost_cents from siso.attempts where id = $1 and outcome = 'send_pending' for update
     )
     update siso.attempts a set outcome = $2, usage_units = $3,
       cost_cents = case when $4::int is null then old.cost_cents else $4::int end,
       result = case when $5::text is null then a.result else (coalesce(a.result, '{}')::jsonb || $5::jsonb)::text end
     from old where a.id = old.id
     returning old.cost_cents as reserved_cents`,
    [transferId, args.outcome, args.usageUnits, args.costCentsParam, metaJson],
  )
  if (!updated) return null
  const reserved = updated.reserved_cents
  // 呼出し側で reservedForSettle が与えられた場合はその金額（再開時の安全側制御）を使う
  const releasedReservation = args.reservedForSettle ?? reserved
  const charged = args.costCentsParam ?? releasedReservation
  await budgetHooks.settleInTx(tx, { reservedCents: releasedReservation, chargedCents: charged })
  return { reservedCents: releasedReservation }
}

const safeFailureReason = (reason: string | undefined, fallback: string) =>
  reason && /^[a-z_]{1,64}$/.test(reason) ? reason : fallback

// 製品 Worker の ocr:evaluate Task。Graphile からは { runId } のみを受け取り、固定Manifestから入力を復元する。
export function createEvaluationTask(options: { pool: Pool; mock: EvaluationMockBoundary }): Task {
  const { pool, mock } = options
  if (!Number.isSafeInteger(mock.costCents) || mock.costCents < 0) throw new Error('invalid_mock_price')
  const provider = `${mock.id}@${mock.version}`
  const budgetHooks = mock.budgetHooks

  return async (rawPayload, helpers) => {
    const parsed = payloadSchema.safeParse(rawPayload)
    if (!parsed.success) return
    const { runId } = parsed.data
    const signal = helpers.abortSignal

    const prepared: PreparedRun | undefined = await transaction(pool, async tx => {
      const run = await lockRun(tx, runId)
      if (!run) return
      const { rows: [prior] } = await tx.query<{ id: string; provider: string; cost_cents: number }>(
        "select id, provider, cost_cents from siso.attempts where run_id = $1 and outcome = 'send_pending' order by seq desc limit 1",
        [run.id],
      )
      if (prior) {
        // 取消済みのRunでも send_pending の照合と判明した費用の精算（または予約返却）は行う。成果確定は後段の running 判定で抑止する。
        if (prior.provider !== provider) {
          if (!budgetHooks) return
          // 予約時と異なるモデル・Providerで起動された場合でも滞留させず、そのProviderを再呼出しせず予約だけ保守回収する
          const recovered = await settleRealAttempt(tx, budgetHooks, prior.id, {
            outcome: 'lost', usageUnits: 0, costCentsParam: null,
            meta: { recoveredWithDifferentProvider: true, priorProvider: prior.provider },
          })
          if (recovered && run.status === 'running') return endRun(tx, run.id, 'failed', 'transfer_lost')
          return
        }
        const manifest = readManifest(run)
        if (!verifyManifestIntegrity(manifest)) {
          if (budgetHooks) {
            const recovered = await settleRealAttempt(tx, budgetHooks, prior.id, {
              outcome: 'lost', usageUnits: 0, costCentsParam: null, meta: { recoveredReason: 'input_changed' },
            })
            if (recovered && run.status === 'running') return endRun(tx, run.id, 'failed', 'input_changed')
            return
          }
          return endRun(tx, run.id, 'failed', 'input_changed')
        }
        return { transferId: prior.id, manifest, reconcile: true, estimateCents: prior.cost_cents }
      }
      if (!['pending', 'running'].includes(run.status)) return
      signal?.throwIfAborted()
      const actor = await authorization(tx, run.source_id, run.created_by)
      if (!actor || !canRequestOcr(actor, actor.visibility)) return endRun(tx, run.id, 'failed', 'permission_denied')
      const manifest = readManifest(run)
      const { rows: [pair] } = await tx.query<{ original_hash: string; raw_text: string; alto_text: string }>(
        `select o.sha256 original_hash, raw.body::text raw_text, alto.body::text alto_text
         from siso.runs r
         join siso.original_files o on (o.id, o.source_id, o.version) = (r.original_file_id, r.source_id, r.input_version)
         join siso.artifacts raw on (raw.run_id, raw.source_id, raw.output_version) = (r.id, r.source_id, r.input_version)
         join siso.artifacts alto on (alto.run_id, alto.source_id, alto.output_version) = (r.id, r.source_id, r.input_version)
         where (r.id, r.source_id, r.input_version, o.id, raw.id, alto.id) = ($1, $2, $3, $4, $5, $6)
           and r.kind = 'ocr' and r.status = 'succeeded' and raw.kind = 'ocr_raw' and alto.kind = 'ocr_alto'
         for share of r`,
        [manifest.ocrRunId, manifest.sourceId, manifest.inputVersion, manifest.originalFileId, manifest.rawArtifactId, manifest.altoArtifactId],
      )
      const hashesValid = pair && pair.original_hash === manifest.originalSha256 &&
        sha256Hex(pair.raw_text) === manifest.rawBodySha256 && sha256Hex(pair.alto_text) === manifest.altoBodySha256
      if (!hashesValid || !verifyManifestIntegrity(manifest)) {
        return endRun(tx, run.id, 'failed', 'input_changed')
      }
      const payload = payloadFor(manifest)
      const estimateCents = mock.estimateCostCents ? mock.estimateCostCents(payload) : mock.costCents
      if (!Number.isSafeInteger(estimateCents) || estimateCents < 0) {
        return endRun(tx, run.id, 'failed', 'budget_denied')
      }

      let rightsVersion: string
      if (budgetHooks) {
        // AI-I: 全体・Provider別予算の原子予約と、1回上限・実行回数上限を同一Txで判定する
        const reserved = await budgetHooks.reserveInTx(tx, estimateCents)
        if (!reserved.ok) return endRun(tx, run.id, 'failed', reserved.code)
        const permission = await mock.maySend({
          provider, purpose: 'ocr_evaluate', payload, sourceId: run.source_id, expectedPayloadHash: sha256Hex(payload),
        })
        if (!permission) {
          await budgetHooks.settleInTx(tx, { reservedCents: estimateCents, chargedCents: 0 })
          return endRun(tx, run.id, 'failed', 'transfer_denied')
        }
        rightsVersion = permission
      } else {
        const guard = await authorizeReservedSend({ db: drizzle(tx) }, manifest.budgetId, mock.costCents,
          () => mock.maySend({
            provider, purpose: 'ocr_evaluate', payload, sourceId: run.source_id, expectedPayloadHash: sha256Hex(payload),
          }), budgets)
        if ('rejection' in guard || !('permission' in guard) || typeof guard.permission !== 'string') {
          // 予算残額不足（budget_denied）とモック無効などの送信許可拒否（transfer_denied）を区別して記録する
          return endRun(tx, run.id, 'failed', guard.rejection === outcomes.rejectedBudget ? 'budget_denied' : 'transfer_denied')
        }
        rightsVersion = guard.permission
      }
      // Attemptには内部Manifest・画像・送信ペイロードを保存せず、許諾版と固定入力ハッシュ等の照合値だけを残す
      const { rows: [attempt] } = await tx.query<{ id: string }>(
        `insert into siso.attempts (id, run_id, seq, provider, outcome, result, cost_cents)
         select gen_random_uuid(), $1, coalesce(max(seq), 0) + 1, $2, 'send_pending', $3, $4
         from siso.attempts where run_id = $1 returning id`,
        [run.id, provider, JSON.stringify(budgetHooks ? {
          rightsVersion, qa08RealProvider: true, estimateCents, payloadHash: manifest.payloadHash,
        } : { rightsVersion }), estimateCents],
      )
      await tx.query("update siso.runs set status = 'running' where id = $1", [run.id])
      return { transferId: attempt.id, manifest, reconcile: false, rightsVersion, estimateCents }
    })
    if (!prepared) return

    signal?.throwIfAborted()
    if (!prepared.reconcile) {
      // 送信前記録のコミット後、呼出しの直前に主体と許諾版を再確認する（AI-H）
      const allowed = await transaction(pool, async tx => {
        const run = await lockRun(tx, runId)
        if (!run) return false
        const actor = await authorization(tx, run.source_id, run.created_by)
        if (run.status === 'running' && actor && canRequestOcr(actor, actor.visibility)) {
          const payload = payloadFor(prepared.manifest)
          const rightsVersion = await mock.maySend({
            provider, purpose: 'ocr_evaluate', payload, sourceId: run.source_id, expectedPayloadHash: sha256Hex(payload),
          })
          if (rightsVersion && rightsVersion === prepared.rightsVersion) return true
        }
        await tx.query("update siso.attempts set outcome = 'send_denied' where id = $1 and outcome = 'send_pending'",
          [prepared.transferId])
        if (budgetHooks) {
          await budgetHooks.settleInTx(tx, { reservedCents: prepared.estimateCents, chargedCents: 0 })
        } else {
          await settle({ db: drizzle(tx) }, prepared.manifest.budgetId, mock.costCents, false, budgets)
        }
        if (run.status === 'running') await endRun(tx, run.id, 'failed', 'transfer_denied')
        return false
      })
      if (!allowed) return
    }
    if (signal?.aborted) {
      if (!budgetHooks) signal.throwIfAborted()
      // 実Provider経路でHTTP dispatch前に中断された場合は未送信が確定しているため、予約を全額返却して終端する
      await transaction(pool, async tx => {
        const run = await lockRun(tx, runId)
        if (!run) return
        const released = await tx.query(
          "update siso.attempts set outcome = 'send_denied' where id = $1 and outcome = 'send_pending'",
          [prepared.transferId],
        )
        if ((released.rowCount ?? 0) === 1 && budgetHooks) {
          await budgetHooks.settleInTx(tx, { reservedCents: prepared.estimateCents, chargedCents: 0 })
        }
        if (run.status === 'running') await endRun(tx, run.id, 'cancelled', 'cancelled')
      })
      return
    }
    const response = prepared.reconcile
      ? await mock.reconcile(prepared.transferId)
      : await mock.call(payloadFor(prepared.manifest), prepared.transferId, signal)
    signal?.throwIfAborted()
    // モックの従来経路では unknown で例外を投げて Graphile の再試行（send_pending から reconcile）に委譲する。
    // 実Provider経路（budgetHooks有）では例外で再投入せず、このTx内で保守的に精算して失敗終端にする（自動再送しない）。
    if (response !== 'lost' && 'unknown' in response && !budgetHooks) {
      await pool.query(
        `update siso.attempts set result = (coalesce(result, '{}')::jsonb || '{"resultUnknown":true}'::jsonb)::text
         where id = $1 and outcome = 'send_pending'`,
        [prepared.transferId],
      )
      throw new Error('transfer_unknown')
    }

    await transaction(pool, async tx => {
      const run = await lockRun(tx, runId)
      if (!run) return

      if (!budgetHooks) {
        const isLost = response === 'lost'
        const successCall = typeof response === 'object' && response !== null && 'result' in response ? response : null
        if (!isLost && !successCall) throw new Error('transfer_unknown')
        const { rows: [attempt] } = await tx.query<{ cost_cents: number }>(
          `update siso.attempts set outcome = $2, usage_units = $3
           where id = $1 and outcome = 'send_pending' returning cost_cents`,
          [prepared.transferId, isLost ? 'lost' : 'settled', isLost || !successCall ? 0 : successCall.usageUnits],
        )
        if (!attempt) return
        await settle({ db: drizzle(tx) }, prepared.manifest.budgetId, attempt.cost_cents, !isLost, budgets)
        if (run.status !== 'running') return
        if (isLost || !successCall) return endRun(tx, run.id, 'failed', 'transfer_lost')
        const actor = await authorization(tx, run.source_id, run.created_by)
        if (!actor || !canRequestOcr(actor, actor.visibility)) return endRun(tx, run.id, 'failed', 'permission_revoked')
        const evaluation = readEvaluation(successCall.result, prepared.manifest.regions)
        await appendEvaluationArtifact(tx, run.source_id, run.input_version, {
          manifest: toPublicManifest(prepared.manifest),
          transferId: prepared.transferId,
          coordinateBasis: 'rendered_page_pixels',
          regions: evaluation,
          coverage: {
            targeted: prepared.manifest.regions.length,
            evaluated: evaluation.filter(region => region.state === 'evaluated').length,
            unreadable: evaluation.filter(region => region.findings.some(item => item.kind === 'unreadable')).length,
            notRun: evaluation.filter(region => region.state === 'not_run').length,
            invalid: evaluation.filter(region => region.state === 'invalid_response').length,
          },
        }, run.id)
        await endRun(tx, run.id, 'succeeded')
        return
      }

      // ---- ここから実Provider（budgetHooks有）の精算・確定処理 ----
      if (response === 'lost') {
        // プロセス停止からの再開で未完了の send_pending を回収できない場合。再送はせず、予約枠を保守的に消費扱いで精算する。
        const settledResult = await settleRealAttempt(tx, budgetHooks, prepared.transferId, {
          outcome: 'lost', usageUnits: 0, costCentsParam: null,
        })
        if (!settledResult) return
        if (run.status === 'running') await endRun(tx, run.id, 'failed', 'transfer_lost')
        return
      }
      if ('failed' in response || 'unknown' in response) {
        const ambiguous = 'unknown' in response ? true : Boolean(response.ambiguous)
        // 到達不明・タイムアウト・Usage不明は「0円」とみなさず、事前予約額を保守的に消費扱いにする。
        // 明確な事前拒否（401/404/400/429等）は chargedCostCents（通常0、課金方針違反時は実費）だけを精算する。
        const costCentsParam = ambiguous ? null : (response as { chargedCostCents?: number }).chargedCostCents ?? 0
        const reason = 'unknown' in response
          ? 'transfer_unknown'
          : safeFailureReason(response.reason, 'provider_error')
        const settledResult = await settleRealAttempt(tx, budgetHooks, prepared.transferId, {
          outcome: ambiguous ? (response && 'failed' in response ? 'failed' : 'unknown') : 'failed',
          usageUnits: 0, costCentsParam, meta: (response as { meta?: Record<string, unknown> }).meta,
        })
        if (!settledResult) return
        if (run.status === 'running') await endRun(tx, run.id, 'failed', reason)
        return
      }

      // 正常応答: 実Usageに基づく実費（セント丸め済み）で精算し、従来のZod検証器で所見を検証する
      const usageUnits = response.usageUnits
      const meta = response.meta
      const provisionalMeta = meta ? JSON.stringify(meta) : null
      const { rows: [updated] } = await tx.query<{ reserved_cents: number }>(
        `with old as (
           select id, cost_cents from siso.attempts where id = $1 and outcome = 'send_pending' for update
         )
         update siso.attempts a set outcome = 'settled', usage_units = $2,
           cost_cents = $3::int,
           result = case when $4::text is null then a.result else (coalesce(a.result, '{}')::jsonb || $4::jsonb)::text end
         from old where a.id = old.id
         returning old.cost_cents as reserved_cents`,
        [prepared.transferId, usageUnits, response.chargedCostCents ?? mock.costCents, provisionalMeta],
      )
      if (!updated) return
      const charged = response.chargedCostCents ?? updated.reserved_cents
      await budgetHooks.settleInTx(tx, { reservedCents: updated.reserved_cents, chargedCents: charged })
      if (run.status !== 'running') return
      if (charged > updated.reserved_cents || charged > budgetHooks.config.maxRequestCents) {
        // 実費が事前予約額や1回リクエスト上限を超えた場合は実費だけ精算し、異常終了として成果を確定させない
        return endRun(tx, run.id, 'failed', 'request_cost_exceeded')
      }
      const actor = await authorization(tx, run.source_id, run.created_by)
      if (!actor || !canRequestOcr(actor, actor.visibility)) return endRun(tx, run.id, 'failed', 'permission_revoked')
      const evaluation = readEvaluation(response.result, prepared.manifest.regions)
      await appendEvaluationArtifact(tx, run.source_id, run.input_version, {
        manifest: toPublicManifest(prepared.manifest),
        transferId: prepared.transferId,
        coordinateBasis: 'rendered_page_pixels',
        regions: evaluation,
        coverage: {
          targeted: prepared.manifest.regions.length,
          evaluated: evaluation.filter(region => region.state === 'evaluated').length,
          unreadable: evaluation.filter(region => region.findings.some(item => item.kind === 'unreadable')).length,
          notRun: evaluation.filter(region => region.state === 'not_run').length,
          invalid: evaluation.filter(region => region.state === 'invalid_response').length,
        },
      }, run.id)
      await endRun(tx, run.id, 'succeeded')
    })
  }
}
