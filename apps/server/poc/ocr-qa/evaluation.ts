import { createHash } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import type { Task } from 'graphile-worker'
import { Pool, type PoolClient } from 'pg'
import { z } from 'zod'
import { canCancelRun, canRequestOcr, type Actor } from '../../src/auth/auth.ts'
import { budgets } from '../../src/db/schema.ts'
import { openVerifiedOriginal } from '../../src/storage/originals.ts'
import { authorizeReservedSend, outcomes, settle, type MockCallResult } from '../ai/pipeline.ts'
import { readEvaluation, regionSchema } from './results.ts'

export const evaluationTask = 'poc_ocr_evaluate'
const requestSchema = z.strictObject({
  sourceId: z.number().int().positive(),
  inputVersion: z.number().int().positive(),
  originalFileId: z.uuid(),
  ocrRunId: z.uuid(),
  rawId: z.uuid(),
  altoId: z.uuid(),
  budgetId: z.uuid(),
  regions: z.array(regionSchema).min(1),
})
type Request = z.infer<typeof requestSchema>
type Manifest = Request & { originalHash: string; rawHash: string; altoHash: string; payloadHash: string }
type Run = { id: string; source_id: number; input_version: number; created_by: string; status: string; result: string }
type Visibility = Parameters<typeof canRequestOcr>[1]
type Permission = { provider: string; purpose: 'ocr_evaluate'; manifest: Manifest; payload: string }
type MockBoundary = {
  id: string
  version: string
  costCents: number
  maySend: (request: Permission) => Promise<string | false>
  call: (payload: string, transferId: string, signal?: AbortSignal) => Promise<MockCallResult>
  reconcile: (transferId: string) => Promise<MockCallResult | 'lost'>
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const payloadFor = (request: Request) => JSON.stringify({
  purpose: 'ocr_evaluate',
  promptVersion: 'qa06-mock-v1',
  regions: request.regions.map(({ id, text, imageBase64 }) => ({ id, text, imageBase64 })),
})

export function isolatedPool(connectionString: string) {
  const url = new URL(connectionString)
  if (url.pathname !== '/siso_qa06_poc' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search) {
    throw new Error('QA-06 requires a dedicated local database')
  }
  return new Pool({ connectionString })
}

async function transaction<T>(pool: Pool, operation: (tx: PoolClient) => Promise<T>) {
  const tx = await pool.connect()
  try {
    await tx.query('begin')
    const result = await operation(tx)
    await tx.query('commit')
    return result
  } catch (error) {
    await tx.query('rollback')
    throw error
  } finally {
    tx.release()
  }
}

async function authorization(tx: PoolClient, sourceId: number, actorId: string) {
  const { rows } = await tx.query<Actor & { visibility: Visibility }>(
    `select u.id, u.role, u.stopped, s.visibility
     from siso.auth_user u cross join siso.sources s
     where u.id = $1 and s.id = $2 for share of u, s`, [actorId, sourceId],
  )
  return rows[0]
}

async function inputHashes(tx: PoolClient, input: Request) {
  const { rows } = await tx.query<{ original_hash: string; raw: string; alto: string }>(
    `select o.sha256 original_hash, raw.body::text raw, alto.body::text alto
     from siso.runs r
     join siso.original_files o on (o.id, o.source_id, o.version) = (r.original_file_id, r.source_id, r.input_version)
     join siso.artifacts raw on (raw.run_id, raw.source_id, raw.output_version) = (r.id, r.source_id, r.input_version)
     join siso.artifacts alto on (alto.run_id, alto.source_id, alto.output_version) = (r.id, r.source_id, r.input_version)
     where (r.id, r.source_id, r.input_version, o.id, raw.id, alto.id) = ($1, $2, $3, $4, $5, $6)
       and r.kind = 'ocr' and r.status = 'succeeded' and raw.kind = 'ocr_raw' and alto.kind = 'ocr_alto'
       and raw.body->>'inputOriginalFileId' = o.id::text and alto.body->>'inputOriginalFileId' = o.id::text
       and raw.body->>'inputSha256' = o.sha256 and alto.body->>'inputSha256' = o.sha256
     for share of r`,
    [input.ocrRunId, input.sourceId, input.inputVersion, input.originalFileId, input.rawId, input.altoId],
  )
  const match = rows[0]
  if (!match) throw new Error('invalid_ocr_input')
  const { pages } = JSON.parse(match.alto) as { pages: { page: number; width: number; height: number }[] }
  if (input.regions.some(region => {
    const page = pages.find(value => value.page === region.page)
    const [x, y, width, height] = region.rect
    return !page || x + width > page.width || y + height > page.height
  })) throw new Error('invalid_region')
  return { originalHash: match.original_hash, rawHash: hash(match.raw), altoHash: hash(match.alto) }
}

export function startEvaluation(pool: Pool, actorId: string, rawInput: Request, storageRoot: string) {
  const input = requestSchema.parse(rawInput)
  if (new Set(input.regions.map(region => region.id)).size !== input.regions.length) throw new Error('duplicate_region')
  return transaction(pool, async tx => {
    const actor = await authorization(tx, input.sourceId, actorId)
    if (!actor || !canRequestOcr(actor, actor.visibility)) throw new Error('permission_denied')
    const hashes = await inputHashes(tx, input)
    const { rows: [original] } = await tx.query<{ size: string }>(
      'select size from siso.original_files where id = $1', [input.originalFileId],
    )
    const size = Number(original.size)
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error('invalid_original_size')
    const verified = await openVerifiedOriginal(storageRoot, {
      id: input.originalFileId, size, sha256: hashes.originalHash,
    })
    await verified.cancel()
    const manifest: Manifest = { ...input, ...hashes, payloadHash: hash(payloadFor(input)) }
    const { rows: [run] } = await tx.query<{ id: string }>(
      `insert into siso.runs (kind, source_id, input_version, original_file_id, budget_id, created_by, result)
       values ('ocr_evaluate', $1, $2, $3, $4, $5, $6) returning id`,
      [input.sourceId, input.inputVersion, input.originalFileId, input.budgetId, actorId, JSON.stringify(manifest)],
    )
    const { rows: [job] } = await tx.query('select siso.register_ocr_evaluation_job($1) as id', [run.id])
    if (job.id === null) throw new Error('evaluation_job_not_registered')
    return run.id
  })
}

async function lockRun(tx: PoolClient, id: string) {
  const { rows } = await tx.query<Run>("select * from siso.runs where id = $1 and kind = 'ocr_evaluate' for update", [id])
  return rows[0]
}

async function endRun(tx: PoolClient, id: string, status: string, reason: string | null = null) {
  await tx.query('update siso.runs set status = $2, result = $3, finalized_at = now() where id = $1', [id, status, reason])
}

export function cancelEvaluation(pool: Pool, runId: string, actorId: string) {
  return transaction(pool, async tx => {
    const run = await lockRun(tx, runId)
    if (!run || !['pending', 'running'].includes(run.status)) return false
    const actor = await authorization(tx, run.source_id, actorId)
    if (!actor || !canCancelRun(actor, run.created_by, actor.visibility)) throw new Error('permission_denied')
    await endRun(tx, run.id, 'cancelled')
    return true
  })
}

async function appendArtifact(tx: PoolClient, sourceId: number, version: number, kind: string, body: unknown,
  runId: string | null, parentId: string | null = null, actorId: string | null = null) {
  await tx.query('select pg_advisory_xact_lock(73901, hashtext($1::text))', [`${sourceId}:${version}`])
  const { rows: [row] } = await tx.query<{ id: string }>(
    `insert into siso.artifacts (source_id, output_version, seq, kind, body, run_id, parent_artifact_id, edited_by, origin)
     select $1, $2, coalesce(max(seq), 0) + 1, $3, $4, $5, $6, $7, $8
     from siso.artifacts where source_id = $1 and output_version = $2 returning id`,
    [sourceId, version, kind, JSON.stringify(body), runId, parentId, actorId, actorId ? 'human' : null],
  )
  return row.id
}

export function recordReview(pool: Pool, actorId: string, artifactId: string, input: {
  regionId: string; findingId: string; judgment: 'confirmed' | 'held' | 'dismissed'; evidence: string
}) {
  const review = z.strictObject({
    regionId: z.string().min(1), findingId: z.string().min(1),
    judgment: z.enum(['confirmed', 'held', 'dismissed']), evidence: z.string().trim().min(1),
  }).parse(input)
  return transaction(pool, async tx => {
    const { rows: [artifact] } = await tx.query<{
      source_id: number; output_version: number; body: { regions: ReturnType<typeof readEvaluation> }
    }>("select * from siso.artifacts where id = $1 and kind = 'ocr_evaluation'", [artifactId])
    if (!artifact) throw new Error('evaluation_not_found')
    const actor = await authorization(tx, artifact.source_id, actorId)
    if (!actor || !canRequestOcr(actor, actor.visibility)) throw new Error('permission_denied')
    if (!artifact.body.regions.some(region => region.regionId === review.regionId &&
        region.findings.some(finding => finding.id === review.findingId))) throw new Error('finding_not_found')
    return appendArtifact(tx, artifact.source_id, artifact.output_version, 'ocr_evaluation_review',
      review, null, artifactId, actorId)
  })
}

export function createEvaluationTask(pool: Pool, mock: MockBoundary): Task {
  if (!Number.isSafeInteger(mock.costCents) || mock.costCents < 0) throw new Error('invalid_mock_price')
  return async (job, helpers) => {
    const { runId } = z.strictObject({ runId: z.uuid() }).parse(job)
    const signal = helpers.abortSignal
    const prepared = await transaction(pool, async tx => {
      const run = await lockRun(tx, runId)
      if (!run) return
      const { rows: [prior] } = await tx.query<{ id: string; provider: string; cost_cents: number; result: string }>(
        "select id, provider, cost_cents, result from siso.attempts where run_id = $1 and outcome = 'send_pending'", [run.id],
      )
      if (prior) {
        if (prior.provider !== `${mock.id}@${mock.version}`) throw new Error('original_mock_required')
        return { transferId: prior.id, manifest: JSON.parse(prior.result).manifest as Manifest, reconcile: true }
      }
      if (!['pending', 'running'].includes(run.status)) return
      signal?.throwIfAborted()
      const actor = await authorization(tx, run.source_id, run.created_by)
      if (!actor || !canRequestOcr(actor, actor.visibility)) return endRun(tx, run.id, 'failed', 'permission_denied')
      const manifest = JSON.parse(run.result) as Manifest
      const hashes = await inputHashes(tx, manifest)
      const payload = payloadFor(manifest)
      if (hashes.rawHash !== manifest.rawHash || hashes.altoHash !== manifest.altoHash ||
          hashes.originalHash !== manifest.originalHash || hash(payload) !== manifest.payloadHash) {
        return endRun(tx, run.id, 'failed', 'input_changed')
      }
      const db = drizzle(tx)
      const provider = `${mock.id}@${mock.version}`
      const guard = await authorizeReservedSend({ db }, manifest.budgetId, mock.costCents,
        () => mock.maySend({ provider, purpose: 'ocr_evaluate', manifest: structuredClone(manifest), payload }), budgets)
      if (guard.rejection) {
        return endRun(tx, run.id, 'failed', guard.rejection === outcomes.rejectedBudget ? 'budget_denied' : 'transfer_denied')
      }
      const { rows: [attempt] } = await tx.query<{ id: string }>(
        `insert into siso.attempts (run_id, seq, provider, outcome, result, cost_cents)
         values ($1, 1, $2, 'send_pending', $3, $4) returning id`,
        [run.id, provider, JSON.stringify({ manifest, rightsVersion: guard.permission }), mock.costCents],
      )
      await tx.query("update siso.runs set status = 'running' where id = $1", [run.id])
      return { transferId: attempt.id, manifest, reconcile: false, rightsVersion: guard.permission }
    })
    if (!prepared) return

    signal?.throwIfAborted()
    if (!prepared.reconcile) {
      const allowed = await transaction(pool, async tx => {
        const run = await lockRun(tx, runId)
        const actor = await authorization(tx, run.source_id, run.created_by)
        if (run.status === 'running' && actor && canRequestOcr(actor, actor.visibility)) {
          const rightsVersion = await mock.maySend({
            provider: `${mock.id}@${mock.version}`, purpose: 'ocr_evaluate',
            manifest: structuredClone(prepared.manifest), payload: payloadFor(prepared.manifest),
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
      const { rows: [attempt] } = await tx.query<{ cost_cents: number }>(
        `update siso.attempts set outcome = $2, usage_units = $3
         where id = $1 and outcome = 'send_pending' returning cost_cents`,
        [prepared.transferId, response === 'lost' ? 'lost' : 'settled', response === 'lost' ? 0 : response.usageUnits],
      )
      if (!attempt) return
      await settle({ db: drizzle(tx) }, prepared.manifest.budgetId, attempt.cost_cents, response !== 'lost', budgets)
      if (run.status !== 'running') return
      if (response === 'lost') return endRun(tx, run.id, 'failed', 'transfer_lost')
      const actor = await authorization(tx, run.source_id, run.created_by)
      if (!actor || !canRequestOcr(actor, actor.visibility)) return endRun(tx, run.id, 'failed', 'permission_revoked')
      const { regions, ...manifest } = prepared.manifest
      const evaluation = readEvaluation(response.result, regions)
      await appendArtifact(tx, run.source_id, run.input_version, 'ocr_evaluation', {
        manifest: {
          ...manifest,
          regions: regions.map(({ imageBase64, ...region }) => ({
            ...region, imageSha256: createHash('sha256').update(Buffer.from(imageBase64, 'base64')).digest('hex'),
          })),
        },
        transferId: prepared.transferId,
        coordinateBasis: 'rendered_page_pixels',
        regions: evaluation,
        coverage: {
          targeted: regions.length,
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
