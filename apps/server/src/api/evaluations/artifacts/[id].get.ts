import { and, asc, eq, inArray } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { publicEvaluationManifestSchema } from '@siso-den/shared'
import { z } from 'zod'
import { authorizeSourceReader, readError } from '../../../auth/source-reader'
import { artifacts, runs, sources } from '../../../db/schema'
import { buildEvaluationArtifactDetail, matchesRelatedQuery } from '../../../evaluation/dto'
import { C2_RUN_KIND } from '../../../c2/constants'

// 評価Artifact詳細 GET /api/evaluations/artifacts/:id
// 指摘一覧・判読保留・部分疑義・人間の確認履歴・来歴を返す。内部画像Base64や編者IDは含めない。
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader

  const id = z.uuid().safeParse(event.context.params?.id)
  if (!id.success) return readError('NOT_FOUND', '対象の評価成果が見つかりません', 404)

  const [found] = await reader.db.select({ artifact: artifacts }).from(artifacts)
    .innerJoin(sources, eq(sources.id, artifacts.sourceId))
    .where(and(eq(artifacts.id, id.data), eq(artifacts.kind, 'ocr_evaluation'), reader.canRead))
  if (!found) return readError('NOT_FOUND', '対象の評価成果が見つかりません', 404)
  const artifact = found.artifact

  // 来歴の完全性: 生成元Runが同じ史料の ocr_evaluate Run であることを確認する
  if (!artifact.runId) return readError('NOT_FOUND', '対象の評価成果が見つかりません', 404)
  const [ownerRun] = await reader.db.select({ id: runs.id, sourceId: runs.sourceId, kind: runs.kind })
    .from(runs).where(and(eq(runs.id, artifact.runId), eq(runs.sourceId, artifact.sourceId), inArray(runs.kind, ['ocr_evaluate', C2_RUN_KIND])))
  if (!ownerRun) return readError('NOT_FOUND', '対象の評価成果が見つかりません', 404)

  const manifestParsed = publicEvaluationManifestSchema.safeParse((artifact.body as { manifest?: unknown }).manifest)
  if (!manifestParsed.success) return readError('INTERNAL_ERROR', '評価成果の形式を確認できませんでした', 500)
  const manifest = manifestParsed.data

  const query = new URL(event.req.url).searchParams
  if (!matchesRelatedQuery(
    { sourceId: query.get('sourceId') ?? undefined, version: query.get('version') ?? undefined, ocrRunId: query.get('ocrRunId') ?? undefined },
    { sourceId: artifact.sourceId, version: artifact.outputVersion, ocrRunId: manifest.ocrRunId },
  ) || (query.has('altoArtifactId') && query.get('altoArtifactId') !== manifest.altoArtifactId)
    || manifest.sourceId !== artifact.sourceId || manifest.inputVersion !== artifact.outputVersion) {
    return readError('NOT_FOUND', '対象の評価成果が見つかりません', 404)
  }

  const reviewRows = await reader.db.select({
    id: artifacts.id, body: artifacts.body, editedBy: artifacts.editedBy, createdAt: artifacts.createdAt,
  }).from(artifacts).where(and(
    eq(artifacts.kind, 'ocr_evaluation_review'),
    eq(artifacts.parentArtifactId, artifact.id),
    eq(artifacts.sourceId, artifact.sourceId),
  )).orderBy(asc(artifacts.seq))

  const dto = buildEvaluationArtifactDetail({
    artifact,
    body: artifact.body,
    reviews: reviewRows,
    viewerId: reader.actor?.id ?? '',
  })
  return Response.json(dto, { headers: { 'cache-control': 'private, no-store' } })
})
