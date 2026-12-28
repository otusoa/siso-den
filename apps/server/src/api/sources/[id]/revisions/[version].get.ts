import { and, eq } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { revisionDtoSchema } from '@siso-den/shared'
import { authorizeSourceReader, privateHeaders, revisionNumber, sourceNotFound } from '../../../../auth/source-reader'
import { sourceRevisions, sources } from '../../../../db/schema'

export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  const id = revisionNumber(event.context.params?.id)
  const version = revisionNumber(event.context.params?.version)
  if (!id || !version) return sourceNotFound()
  const [revision] = await reader.db.select({
    sourceId: sourceRevisions.sourceId,
    version: sourceRevisions.version,
    body: sourceRevisions.body,
    metadata: sourceRevisions.metadata,
    createdAt: sourceRevisions.createdAt,
  }).from(sourceRevisions).innerJoin(sources, eq(sources.id, sourceRevisions.sourceId))
    .where(and(eq(sources.id, id), eq(sourceRevisions.version, version), reader.canRead))
  if (!revision) return sourceNotFound()
  const metadata = { ...revision.metadata }
  delete metadata._sisoSourceRegistration
  const dto = revisionDtoSchema.parse({ ...revision, metadata, createdAt: revision.createdAt.toISOString() })
  return Response.json(dto, { headers: privateHeaders })
})
