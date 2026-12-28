import { and, eq } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { listRightsRevisionsDtoSchema } from '@siso-den/shared'
import { authorizeSourceReader, sourceNotFound } from '../../auth/source-reader'
import { sources } from '../../db/schema'
import { listLatestRightsRevisions } from '../../c2/rights'

// Rights Registry 最新Revisionの閲覧 GET /api/rights-revisions?sourceId=<n>（researcher/owner/memberの閲覧権限に従う）
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  const rawId = new URL(event.req.url).searchParams.get('sourceId') ?? ''
  const sourceId = /^[1-9]\d*$/.test(rawId) ? Number(rawId) : NaN
  if (!Number.isSafeInteger(sourceId)) return sourceNotFound()
  const [src] = await reader.db.select({ id: sources.id }).from(sources)
    .where(and(eq(sources.id, sourceId), reader.canRead))
  if (!src) return sourceNotFound()
  const revisions = await listLatestRightsRevisions(reader.db.$client, sourceId)
  return Response.json(listRightsRevisionsDtoSchema.parse({ revisions }), { headers: { 'cache-control': 'private, no-store' } })
})
