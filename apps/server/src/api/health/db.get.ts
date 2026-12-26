import { sql } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { getPocDatabase } from '../../db/poc-connection'

export default defineHandler(async () => {
  const db = getPocDatabase()
  if (!db) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })

  try {
    await db.execute(sql`select id from siso_poc.sources limit 1`)
    return { status: 'ok' }
  } catch {
    return Response.json({ error: 'DB_UNAVAILABLE' }, { status: 503 })
  }
})
