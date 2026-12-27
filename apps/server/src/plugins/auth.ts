import { definePlugin } from 'nitro'
import { getAuth } from '../auth/auth'
import { initializeOwner } from '../auth/owner'
import { getDatabase } from '../db/connection'

// 初期オーナーのブートストラップ。資格情報が未設定なら何もしない（任意）。
export default definePlugin(async () => {
  const auth = getAuth()
  const db = getDatabase()
  const username = process.env.SISO_INITIAL_OWNER_USERNAME
  const password = process.env.SISO_INITIAL_OWNER_PASSWORD
  if (!auth || !db || !username || !password) return
  await initializeOwner(db, {
    origin: process.env.SISO_AUTH_ORIGIN!,
    secret: process.env.SISO_AUTH_SECRET!,
  }, { username, password })
})
