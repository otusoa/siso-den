import { and, eq } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { artifactKindSchema, listArtifactsDtoSchema } from '@siso-den/shared'
import { authorizeSourceReader, readError, revisionNumber, sourceNotFound } from '../../../auth/source-reader'
import { artifacts, sources } from '../../../db/schema'
import { jsonResponse } from '../../../runs/dto'

// 機能4: OCR成果の一覧 GET /api/sources/:id/artifacts?version=&kind=（未採用含む・閲覧認可付き）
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

  const conditions = [eq(artifacts.sourceId, sourceId), reader.canRead]
  if (version !== undefined) conditions.push(eq(artifacts.outputVersion, version))
  if (kindParsed?.data) conditions.push(eq(artifacts.kind, kindParsed.data))

  const rows = await reader.db.select({ artifact: artifacts }).from(artifacts)
    .innerJoin(sources, eq(sources.id, artifacts.sourceId))
    .where(and(...conditions)).orderBy(artifacts.outputVersion, artifacts.seq)
  const dto = listArtifactsDtoSchema.parse({
    artifacts: rows.map(({ artifact: row }) => ({
      id: row.id,
      runId: row.runId,
      sourceId: row.sourceId,
      outputVersion: row.outputVersion,
      seq: row.seq,
      kind: row.kind,
      body: row.body as Record<string, unknown>,
      adopted: row.adopted,
      createdAt: row.createdAt.toISOString(),
    })),
  })
  return jsonResponse(dto)
})
