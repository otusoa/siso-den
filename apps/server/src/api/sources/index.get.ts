import { asc } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { listSourcesDtoSchema } from '@siso-den/shared'
import { authorizeSourceReader, privateHeaders } from '../../auth/source-reader'
import { sources } from '../../db/schema'

export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  const rows = await reader.db.select().from(sources).where(reader.canRead).orderBy(asc(sources.id))
  const dto = listSourcesDtoSchema.parse({
    sources: rows.map((row) => ({
      id: row.id,
      title: row.title,
      visibility: row.visibility,
      currentVersion: row.currentVersion,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
  })
  return Response.json(dto, { headers: privateHeaders })
})
