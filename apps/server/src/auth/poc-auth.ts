import { createPocAuth } from '../../poc/auth/auth'
import { getPocDatabase } from '../db/poc-connection'

let auth: ReturnType<typeof createPocAuth> | undefined

export function getPocAuth() {
  const origin = process.env.SISO_POC_AUTH_ORIGIN
  const secret = process.env.SISO_POC_AUTH_SECRET
  if (!origin && !secret) return
  const db = getPocDatabase()
  if (!origin || !secret || secret.length < 32 || !db) {
    throw new Error('認証 PoC の設定が不足しています')
  }
  auth ??= createPocAuth(db, { origin, secret, storageRoot: process.env.SISO_POC_STORAGE_ROOT })
  return auth
}
