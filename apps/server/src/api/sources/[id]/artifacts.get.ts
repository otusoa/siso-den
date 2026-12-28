import { and, eq, notInArray } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { artifactKindSchema, listArtifactsDtoSchema } from '@siso-den/shared'
import { authorizeSourceReader, readError, revisionNumber, sourceNotFound } from '../../../auth/source-reader'
import { artifacts, editorialSeries, runs, sources } from '../../../db/schema'
import { toArtifactDto } from '../../../editorial/dto'
import { jsonResponse } from '../../../runs/dto'

// 機能4・5: 成果一覧 GET /api/sources/:id/artifacts?version=&kind=（未採用・校訂含む・閲覧認可付き）
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader

  const sourceId = revisionNumber(event.context.params?.id)
  if (!sourceId) return sourceNotFound()

  const url = new URL(event.req.url)
  const versionRaw = url.searchParams.get('version') ?? undefined
  const kindRaw = url.searchParams.get('kind') ?? undefined
  const version = versionRaw === undefined ? undefined : revisionNumber(versionRaw)
  if (versionRaw !== undefined && !version) return readError('INVALID_REQUEST', 'version が不正です', 400)
  const kindParsed = kindRaw === undefined ? undefined : artifactKindSchema.safeParse(kindRaw)
  if (kindParsed && !kindParsed.success) return readError('INVALID_REQUEST', 'kind が不正です', 400)

  const conditions = [eq(artifacts.sourceId, sourceId), reader.canRead,
    notInArray(artifacts.kind, ['ocr_evaluation', 'ocr_evaluation_review', 'translation'])]
  if (version !== undefined) conditions.push(eq(artifacts.outputVersion, version))
  if (kindParsed?.data) conditions.push(eq(artifacts.kind, kindParsed.data))

  const [rows, seriesRows] = await Promise.all([
    reader.db.select({ artifact: artifacts, run: runs }).from(artifacts)
      .innerJoin(sources, eq(sources.id, artifacts.sourceId))
      .leftJoin(runs, eq(runs.id, artifacts.runId))
      .where(and(...conditions)).orderBy(artifacts.outputVersion, artifacts.seq),
    reader.db.select().from(editorialSeries).where(eq(editorialSeries.sourceId, sourceId)),
  ])
  const headByBase = new Map(seriesRows.map((s) => [s.sourceArtifactId, s.currentArtifactId]))
  const baseById = new Map(rows.map(({ artifact }) => [artifact.id, artifact]))
  const viewerId = reader.actor?.id ?? ''

  const dto = listArtifactsDtoSchema.parse({
    artifacts: rows.map(({ artifact: row, run }) => {
      const body = row.body as Record<string, unknown>
      const baseId = typeof body.baseArtifactId === 'string' ? body.baseArtifactId : row.id
      const baseRow = baseById.get(baseId)
      const baseBody = (baseRow?.body ?? {}) as Record<string, unknown>
      return toArtifactDto(row, viewerId, {
        headArtifactId: headByBase.get(baseId) ?? null,
        inputVersion: run?.inputVersion ?? row.outputVersion,
        originalFileId: run?.originalFileId ?? (typeof body.inputOriginalFileId === 'string' ? body.inputOriginalFileId : null),
        pageFrom: run?.pageFrom ?? null,
        pageTo: run?.pageTo ?? null,
        engineVersion: (typeof body.engineVersion === 'string' ? body.engineVersion : null)
          ?? (typeof baseBody.engineVersion === 'string' ? baseBody.engineVersion : null),
      })
    }),
  })
  return jsonResponse(dto)
})
