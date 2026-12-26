import { defineHandler } from 'nitro'
import type { Health } from '@siso-den/shared'

export default defineHandler((): Health => ({ status: 'ok' }))
