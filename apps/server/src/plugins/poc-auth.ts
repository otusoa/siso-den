import { definePlugin } from 'nitro'
import { getPocAuth } from '../auth/poc-auth'

export default definePlugin(async () => {
  const auth = getPocAuth()
  if (!auth) return
  try {
    await auth.initializeOwner({
      username: process.env.SISO_POC_INITIAL_OWNER_USERNAME,
      password: process.env.SISO_POC_INITIAL_OWNER_PASSWORD,
    })
  } catch {
    throw new Error('認証 PoC の初期オーナー作成に失敗しました')
  }
})
