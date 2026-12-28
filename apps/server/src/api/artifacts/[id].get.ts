import { and, asc, eq, inArray, notInArray } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { artifactDetailDtoSchema } from '@siso-den/shared'
import { z } from 'zod'
import { authorizeSourceReader, sourceNotFound } from '../../auth/source-reader'
import { artifactAdoptions, artifacts, editorialSeries, sources } from '../../db/schema'
import { toArtifactDto } from '../../editorial/dto'

export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  const id = z.uuid().safeParse(event.context.params?.id)
  if (!id.success) return sourceNotFound()

  const [found] = await reader.db.select({ artifact: artifacts }).from(artifacts)
    .innerJoin(sources, eq(sources.id, artifacts.sourceId))
    .where(and(eq(artifacts.id, id.data), reader.canRead,
      notInArray(artifacts.kind, ['ocr_evaluation', 'ocr_evaluation_review', 'translation'])))
  if (!found) return sourceNotFound()
  const artifact = found.artifact
  const viewerId = reader.actor?.id ?? ''
  const body = artifact.body as Record<string, unknown>
  const baseId = artifact.kind === 'ocr_alto'
    ? artifact.id
    : typeof body.baseArtifactId === 'string' ? body.baseArtifactId : artifact.id

  // 系列内の校訂版を seq 順に取得（親子連鎖の時系列順になる）
  const candidates = await reader.db.select().from(artifacts)
    .where(and(eq(artifacts.sourceId, artifact.sourceId), eq(artifacts.kind, 'ocr_revised'))).orderBy(asc(artifacts.seq))
  const versions = candidates.filter((item) => (item.body as Record<string, unknown>).baseArtifactId === baseId)
  const ids = versions.map((item) => item.id)
  const [seriesRow] = await reader.db.select().from(editorialSeries).where(eq(editorialSeries.sourceArtifactId, baseId))
  const adoptions = ids.length
    ? await reader.db.select().from(artifactAdoptions).where(inArray(artifactAdoptions.artifactId, ids))
    : []

  const dto = artifactDetailDtoSchema.parse({
    artifact: toArtifactDto(artifact, viewerId, {
      headArtifactId: seriesRow?.currentArtifactId ?? null,
      inputVersion: artifact.outputVersion,
      originalFileId: typeof body.inputOriginalFileId === 'string' ? body.inputOriginalFileId : null,
    }),
    editorial: {
      headArtifactId: seriesRow?.currentArtifactId ?? null,
      versions: versions.map((item) => ({
        id: item.id,
        parentArtifactId: item.parentArtifactId,
        origin: item.origin,
        createdAt: item.createdAt.toISOString(),
        adopted: item.adopted,
        isOwn: item.editedBy === viewerId,
      })),
      adoptions: adoptions.map((item) => ({
        artifactId: item.artifactId,
        version: item.version,
        createdAt: item.createdAt.toISOString(),
      })),
    },
  })
  return Response.json(dto, { headers: { 'cache-control': 'private, no-store' } })
})
