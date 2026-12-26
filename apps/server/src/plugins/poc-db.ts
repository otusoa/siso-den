import { definePlugin } from 'nitro'
import { closePocDatabase } from '../db/poc-connection'

export default definePlugin((app) => {
  app.hooks.hook('close', closePocDatabase)
})
