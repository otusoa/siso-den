import { defineHandler } from 'nitro'
import { listProviderProfilesDtoSchema } from '@siso-den/shared'
import { authorizeSourceReader } from '../../auth/source-reader'
import { listLatestProfiles } from '../../c2/provider-profile'

// Provider Profile 最新版の公開DTO一覧 GET /api/provider-profiles（secretRef・内部情報は返さない）
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  const profiles = await listLatestProfiles(reader.db.$client)
  return Response.json(listProviderProfilesDtoSchema.parse({ profiles }), { headers: { 'cache-control': 'private, no-store' } })
})
