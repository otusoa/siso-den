import { defineHandler } from 'nitro'
import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { canEditRevision } from '../../../auth/auth'
import { authorizeSourceReader, readError, revisionNumber, sourceNotFound } from '../../../auth/source-reader'
import { artifactAdoptions, artifacts, runs, sourceRevisions, sources } from '../../../db/schema'
import { jsonResponse, toRunDto } from '../../../runs/dto'
import { enqueueTranslation, translationMockEnabled, translationParagraphs, translationRequest } from '../../../worker/translation-task'

export default defineHandler(async event => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader
  const sourceId = revisionNumber(event.context.params?.id)
  if (!sourceId) return sourceNotFound()
  const [source] = await reader.db.select({ visibility: sources.visibility }).from(sources)
    .where(and(eq(sources.id, sourceId), reader.canRead))
  if (!source) return sourceNotFound()
  if (!reader.actor || !canEditRevision(reader.actor, source.visibility)) {
    return readError('FORBIDDEN', '現代語訳を利用する権限がありません', 403)
  }

  const { db } = reader
  if (event.req.method === 'POST') {
    const request = translationRequest.safeParse(await event.req.json().catch(() => null))
    if (!request.success) return readError('INVALID_REQUEST', '校訂版と段落を指定してください', 400)
    const result = await enqueueTranslation(db.$client, sourceId, reader.actor.id, request.data)
    if (result.error) {
      const messages = {
        FORBIDDEN: '現代語訳を実行する権限がありません',
        MOCK_DISABLED: '翻訳モックが有効になっていません',
        INPUT_NOT_FOUND: '指定の校訂版または段落が見つかりません',
        TRANSLATION_NOT_PERMITTED: '翻訳モックへの利用許諾を確認できません',
      }
      return readError(result.error, messages[result.error], result.status)
    }
    return jsonResponse({ runId: result.id }, 202)
  }
  if (event.req.method !== 'GET') return readError('METHOD_NOT_ALLOWED', 'GETまたはPOSTを使用してください', 405)

  const query = new URL(event.req.url).searchParams
  const artifactId = z.uuid().optional().safeParse(query.get('artifactId') ?? undefined)
  const mode = z.enum(['adopted', 'draft']).default('adopted').safeParse(query.get('mode') ?? undefined)
  if (!artifactId.success || !mode.success) return readError('INVALID_REQUEST', '校訂版の指定が不正です', 400)
  if (artifactId.data) {
    const [input] = await db.select({
      draft: artifacts.body, adoptedText: sourceRevisions.body, adoptedVersion: artifactAdoptions.version,
    }).from(artifacts)
      .leftJoin(artifactAdoptions, and(eq(artifactAdoptions.artifactId, artifacts.id), eq(artifactAdoptions.sourceId, sourceId)))
      .leftJoin(sourceRevisions, and(eq(sourceRevisions.sourceId, sourceId), eq(sourceRevisions.version, artifactAdoptions.version)))
      .where(and(eq(artifacts.id, artifactId.data), eq(artifacts.sourceId, sourceId), eq(artifacts.kind, 'ocr_revised')))
    const text = mode.data === 'adopted' ? input?.adoptedText
      : input?.adoptedVersion === null ? (input.draft as { text?: unknown }).text : undefined
    if (typeof text !== 'string' || text.length > 500_000) return sourceNotFound()
    return jsonResponse({ paragraphs: translationParagraphs(text) })
  }

  const [editions, history] = await Promise.all([
    db.select({ id: artifacts.id, draftVersion: artifacts.outputVersion, adoptedVersion: artifactAdoptions.version, createdAt: artifacts.createdAt })
      .from(artifacts).leftJoin(artifactAdoptions, and(eq(artifactAdoptions.artifactId, artifacts.id), eq(artifactAdoptions.sourceId, sourceId)))
      .where(and(eq(artifacts.sourceId, sourceId), eq(artifacts.kind, 'ocr_revised')))
      .orderBy(desc(artifactAdoptions.version), desc(artifacts.createdAt)),
    db.select({ run: runs, artifactId: artifacts.id, result: artifacts.body })
      .from(runs).leftJoin(artifacts, and(eq(artifacts.runId, runs.id), eq(artifacts.kind, 'translation'), eq(artifacts.sourceId, sourceId)))
      .where(and(eq(runs.sourceId, sourceId), eq(runs.kind, 'translate')))
      .orderBy(desc(runs.createdAt)),
  ])
  return jsonResponse({
    enabled: translationMockEnabled(),
    editions,
    history: history.map(({ run, artifactId: id, result }) => ({ run: toRunDto(run), artifactId: id, result })),
  })
})
