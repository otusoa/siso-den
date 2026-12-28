import { defineHandler } from 'nitro'
import { createRightsRevisionRequestSchema, rightsRevisionDtoSchema } from '@siso-den/shared'
import { isOwner } from '../../auth/auth'
import { authorizeSourceReader, readError } from '../../auth/source-reader'
import { registerRightsRevision } from '../../c2/rights'

// Rights Rule 新規Revision登録 POST /api/rights-revisions（owner限定・追記のみ）
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  if (!reader.actor || !isOwner(reader.actor)) return readError('OWNER_ONLY_OPERATION', '権利ルールの登録はオーナーのみ可能です', 403)

  let body: unknown
  try { body = await event.req.json() } catch { return readError('INVALID_REQUEST', 'リクエスト本体がJSONではありません', 400) }
  const parsed = createRightsRevisionRequestSchema.safeParse(body)
  if (!parsed.success) return readError('INVALID_REQUEST', '権利ルールの形式が不正です', 400)

  const result = await registerRightsRevision(reader.db.$client, reader.actor, parsed.data)
  if (result.status !== 201 || !result.row) return readError(result.code || 'FORBIDDEN', '権利ルールを登録できませんでした', result.status)
  return Response.json(rightsRevisionDtoSchema.parse(result.row), { status: 201, headers: { 'cache-control': 'private, no-store' } })
})
