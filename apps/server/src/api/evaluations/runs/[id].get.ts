import { and, eq, inArray } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { evaluationRunDetailDtoSchema, publicEvaluationManifestSchema, type PublicEvaluationManifestDto } from '@siso-den/shared'
import { z } from 'zod'
import type { Database } from '../../../auth/auth'
import { authorizeSourceReader, readError } from '../../../auth/source-reader'
import { attempts, artifacts, runs, sources } from '../../../db/schema'
import { failureCodeFromRun, matchesRelatedQuery, ocrRunIdFromRunResult, publicManifestFromRunResult } from '../../../evaluation/dto'
import { toRunDto } from '../../../runs/dto'
import { C2_RUN_KIND } from '../../../c2/constants'

// 評価Run詳細 GET /api/evaluations/runs/:id（Attemptの result・内部送信前記録は返さない）
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader

  const id = z.uuid().safeParse(event.context.params?.id)
  if (!id.success) return readError('NOT_FOUND', '対象のRunが見つかりません', 404)

  const [found] = await reader.db.select({ run: runs }).from(runs)
    .innerJoin(sources, eq(sources.id, runs.sourceId))
    .where(and(eq(runs.id, id.data), inArray(runs.kind, ['ocr_evaluate', C2_RUN_KIND]), reader.canRead))
  if (!found) return readError('NOT_FOUND', '対象のRunが見つかりません', 404)

  const run = found.run
  const artifactRows = await reader.db.select({ id: artifacts.id, body: artifacts.body }).from(artifacts)
    .where(and(eq(artifacts.runId, run.id), eq(artifacts.sourceId, run.sourceId), eq(artifacts.kind, 'ocr_evaluation')))
  const fromArtifact = artifactRows.length
    ? publicEvaluationManifestSchema.safeParse((artifactRows[0].body as { manifest?: unknown }).manifest)
    : undefined
  const manifest = fromArtifact?.success ? fromArtifact.data : publicManifestFromRunResult(run.result)
  if (manifest && (manifest.sourceId !== run.sourceId || manifest.inputVersion !== run.inputVersion)) {
    return readError('NOT_FOUND', '対象のRunが見つかりません', 404)
  }

  const query = new URL(event.req.url).searchParams
  if (!matchesRelatedQuery(
    { sourceId: query.get('sourceId') ?? undefined, version: query.get('version') ?? undefined, ocrRunId: query.get('ocrRunId') ?? undefined },
    { sourceId: run.sourceId, version: run.inputVersion, ocrRunId: manifest?.ocrRunId ?? ocrRunIdFromRunResult(run.result) },
  )) {
    return readError('NOT_FOUND', '対象のRunが見つかりません', 404)
  }

  // 意図的に result 列を選択しない（内部の送信前記録・来歴をHTTPへ出さない）
  const rows = await reader.db.select({
    id: attempts.id,
    seq: attempts.seq,
    provider: attempts.provider,
    outcome: attempts.outcome,
    usageUnits: attempts.usageUnits,
    costCents: attempts.costCents,
    createdAt: attempts.createdAt,
  }).from(attempts).where(eq(attempts.runId, run.id)).orderBy(attempts.seq)

  const dto = evaluationRunDetailDtoSchema.parse({
    run: toRunDto(run),
    manifest: (manifest ?? null) as PublicEvaluationManifestDto | null,
    attempts: rows.map(row => ({ ...row, createdAt: row.createdAt.toISOString() })),
    evaluationArtifactIds: artifactRows.map(row => row.id),
    failureCode: failureCodeFromRun(run.status, run.result),
  })
  return Response.json(dto, { headers: { 'cache-control': 'private, no-store' } })
})
