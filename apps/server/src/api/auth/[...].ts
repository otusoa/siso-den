import { defineHandler } from 'nitro'
import { getAuth } from '../../auth/auth'

// Better Auth本体のハンドラ（サインイン・サインアウト・セッション）。
// 招待・原典配信などの領域固有ルートは /api/sources 側に置く。
export default defineHandler((event) => {
  const auth = getAuth()
  return auth ? auth.handler(event.req) : Response.json(
    { error: { code: 'NOT_CONFIGURED', message: '認証が設定されていません' } },
    { status: 503, headers: { 'cache-control': 'no-store' } },
  )
})
