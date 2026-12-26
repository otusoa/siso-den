import { defineHandler } from 'nitro'

export default defineHandler(() => Response.json({ error: 'NOT_FOUND' }, { status: 404 }))
