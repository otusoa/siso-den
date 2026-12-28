import { defineHandler } from 'nitro'
import { createProviderProfileRevisionRequestSchema, providerProfilePublicDtoSchema } from '@siso-den/shared'
import { isOwner } from '../../auth/auth'
import { authorizeSourceReader, readError } from '../../auth/source-reader'
import { registerProviderProfileRevision } from '../../c2/provider-profile'

// Provider Profile 新規Revision登録 POST /api/provider-profiles（owner限定・追記のみ）
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  if (!reader.actor || !isOwner(reader.actor)) return readError('OWNER_ONLY_OPERATION', 'Provider Profileの登録はオーナーのみ可能です', 403)

  let body: unknown
  try { body = await event.req.json() } catch { return readError('INVALID_REQUEST', 'リクエスト本体がJSONではありません', 400) }
  const parsed = createProviderProfileRevisionRequestSchema.safeParse(body)
  if (!parsed.success) return readError('INVALID_REQUEST', 'Profileの形式が不正です', 400)

  const result = await registerProviderProfileRevision(reader.db.$client, reader.actor, parsed.data.body)
  if (result.status !== 201 || !result.profile) return readError(result.code || 'FORBIDDEN', 'Profileを登録できませんでした', result.status)
  return Response.json(providerProfilePublicDtoSchema.parse(result.profile), { status: 201, headers: { 'cache-control': 'private, no-store' } })
})
