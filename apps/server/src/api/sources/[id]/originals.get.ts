import { and, asc, eq } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { listOriginalFilesDtoSchema } from '@siso-den/shared'
import { authorizeSourceReader, privateHeaders, readError, revisionNumber, sourceNotFound } from '../../../auth/source-reader'
import { originalFiles, sourceRevisions, sources } from '../../../db/schema'

export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  const id = revisionNumber(event.context.params?.id)
  if (!id) return sourceNotFound()
  const version = revisionNumber(new URL(event.req.url).searchParams.get('version') ?? undefined)
  if (!version) return readError('INVALID_REQUEST', '対象の版を指定してください', 400)

  const rows = await reader.db.select({ file: originalFiles }).from(sources)
    .innerJoin(sourceRevisions, eq(sourceRevisions.sourceId, sources.id))
    .leftJoin(originalFiles, and(eq(originalFiles.sourceId, sources.id), eq(originalFiles.version, sourceRevisions.version)))
    .where(and(eq(sources.id, id), eq(sourceRevisions.version, version), reader.canRead))
    .orderBy(asc(originalFiles.createdAt), asc(originalFiles.id))
  if (!rows.length) return sourceNotFound()
  const originals = rows.flatMap(({ file }) => file ? [{ ...file, createdAt: file.createdAt.toISOString() }] : [])
  return Response.json(listOriginalFilesDtoSchema.parse({ originals }), { headers: privateHeaders })
})
