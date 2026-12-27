import { defineHandler } from 'nitro'
import { getPocAuth } from '../../auth/poc-auth'

export default defineHandler((event) => {
  const auth = getPocAuth()
  return auth ? auth.handle(event.req) : Response.json({ error: 'NOT_FOUND' }, { status: 404 })
})
