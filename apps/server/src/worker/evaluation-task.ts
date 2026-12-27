import { drizzle } from 'drizzle-orm/node-postgres'
import type { Task } from 'graphile-worker'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { canRequestOcr, type Actor } from '../auth/auth.ts'
import { budgets } from '../db/schema.ts'
import { inputManifestSchema, payloadFor, sha256Hex, toPublicManifest, verifyManifestIntegrity, type InputManifest } from '../evaluation/manifest.ts'
import { readEvaluation } from '../evaluation/results.ts'
import { authorizeReservedSend, outcomes, settle, type MockCallResult } from '../../poc/ai/pipeline.ts'

const payloadSchema = z.strictObject({ runId: z.uuid() })
type Visibility = Parameters<typeof canRequestOcr>[1]
type RunRow = { id: string; source_id: number; input_version: number; created_by: string; status: string; result: string | null }
export type EvaluationMockBoundary = {
  id: string
  version: string
  costCents: number
  maySend: (request: { provider: string; purpose: 'ocr_evaluate'; payload: string }) => Promise<string | false>
  call: (payload: string, transferId: string, signal?: AbortSignal) => Promise<MockCallResult>
  reconcile: (transferId: string) => Promise<MockCallResult | 'lost'>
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

async function endRun(tx: PoolClient, id: string, status: string, reason: string | null = null) {
  await tx.query('update siso.runs set status = $2, result = $3, finalized_at = now() where id = $1', [id, status, reason])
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

// 製品 Worker の ocr:evaluate Task。Graphile からは { runId } のみを受け取り、固定Manifestから入力を復元する。
export function createEvaluationTask(options: { pool: Pool; mock: EvaluationMockBoundary }): Task {
  const { pool, mock } = options
  if (!Number.isSafeInteger(mock.costCents) || mock.costCents < 0) throw new Error('invalid_mock_price')
  const provider = `${mock.id}@${mock.version}`

  return async (rawPayload, helpers) => {
    const parsed = payloadSchema.safeParse(rawPayload)
    if (!parsed.success) return
    const { runId } = parsed.data
    const signal = helpers.abortSignal

    const prepared = await transaction(pool, async tx => {
      const run = await lockRun(tx, runId)
      if (!run) return
      const { rows: [prior] } = await tx.query<{ id: string; provider: string }>(
        "select id, provider from siso.attempts where run_id = $1 and outcome = 'send_pending' order by seq desc limit 1",
        [run.id],
      )
      if (prior) {
        // 取消済みのRunでも send_pending の照合と判明した費用の精算（または予約返却）は行う。成果確定は後段の running 判定で抑止する。
        if (prior.provider !== provider) return
        const manifest = readManifest(run)
        if (!verifyManifestIntegrity(manifest)) return endRun(tx, run.id, 'failed', 'input_changed')
        // 結果不明だった試行の照合。同じ transferId を使って再送せずに確認する
        return { transferId: prior.id, manifest, reconcile: true }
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
      const guard = await authorizeReservedSend({ db: drizzle(tx) }, manifest.budgetId, mock.costCents,
        () => mock.maySend({ provider, purpose: 'ocr_evaluate', payload }), budgets)
      if (guard.rejection) {
        return endRun(tx, run.id, 'failed', guard.rejection === outcomes.rejectedBudget ? 'budget_denied' : 'transfer_denied')
      }
      // Attemptには内部Manifest・画像・送信ペイロードを保存せず、許諾版の照合値だけを残す
      const { rows: [attempt] } = await tx.query<{ id: string }>(
        `insert into siso.attempts (id, run_id, seq, provider, outcome, result, cost_cents)
         select gen_random_uuid(), $1, coalesce(max(seq), 0) + 1, $2, 'send_pending', $3, $4
         from siso.attempts where run_id = $1 returning id`,
        [run.id, provider, JSON.stringify({ rightsVersion: guard.permission }), mock.costCents],
      )
      await tx.query("update siso.runs set status = 'running' where id = $1", [run.id])
      return { transferId: attempt.id, manifest, reconcile: false, rightsVersion: guard.permission }
    })
    if (!prepared) return

    signal?.throwIfAborted()
    if (!prepared.reconcile) {
      // 送信前記録のコミット後、モック呼出しの直前に主体と許諾版を再確認する（AI-H）
      const allowed = await transaction(pool, async tx => {
        const run = await lockRun(tx, runId)
        if (!run) return false
        const actor = await authorization(tx, run.source_id, run.created_by)
        if (run.status === 'running' && actor && canRequestOcr(actor, actor.visibility)) {
          const rightsVersion = await mock.maySend({
            provider, purpose: 'ocr_evaluate', payload: payloadFor(prepared.manifest),
          })
          if (rightsVersion && rightsVersion === prepared.rightsVersion) return true
        }
        await tx.query("update siso.attempts set outcome = 'send_denied' where id = $1 and outcome = 'send_pending'",
          [prepared.transferId])
        await settle({ db: drizzle(tx) }, prepared.manifest.budgetId, mock.costCents, false, budgets)
        if (run.status === 'running') await endRun(tx, run.id, 'failed', 'transfer_denied')
        return false
      })
      if (!allowed) return
    }
    signal?.throwIfAborted()
    const response = prepared.reconcile
      ? await mock.reconcile(prepared.transferId)
      : await mock.call(payloadFor(prepared.manifest), prepared.transferId, signal)
    signal?.throwIfAborted()
    if (response !== 'lost' && 'unknown' in response) throw new Error('transfer_unknown')

    await transaction(pool, async tx => {
      const run = await lockRun(tx, runId)
      if (!run) return
      const { rows: [attempt] } = await tx.query<{ cost_cents: number }>(
        `update siso.attempts set outcome = $2, usage_units = $3
         where id = $1 and outcome = 'send_pending' returning cost_cents`,
        [prepared.transferId, response === 'lost' ? 'lost' : 'settled', response === 'lost' ? 0 : response.usageUnits],
      )
      // 再試行・完了後の再投入では送金精算も成果登録も二度行わない
      if (!attempt) return
      await settle({ db: drizzle(tx) }, prepared.manifest.budgetId, attempt.cost_cents, response !== 'lost', budgets)
      if (run.status !== 'running') return
      if (response === 'lost') return endRun(tx, run.id, 'failed', 'transfer_lost')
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
