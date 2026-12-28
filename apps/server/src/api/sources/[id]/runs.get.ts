import { and, desc, eq, inArray } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { z } from 'zod'
import { listOcrRunsDtoSchema } from '@siso-den/shared'
import { authorizeSourceReader, privateHeaders, readError, revisionNumber, sourceNotFound } from '../../../auth/source-reader'
import { artifacts, attempts, runs, sources } from '../../../db/schema'
import { toRunDto } from '../../../runs/dto'

// OCR実行履歴・現在状態 GET /api/sources/:id/runs?originalFileId=&version=（Runを正本・閲覧認可付き）
export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader

  const sourceId = revisionNumber(event.context.params?.id)
  if (!sourceId) return sourceNotFound()

  const query = new URL(event.req.url).searchParams
  const originalFileIdRaw = query.get('originalFileId')
  const originalFileId = originalFileIdRaw === null ? undefined : z.uuid().safeParse(originalFileIdRaw).data
  if (originalFileIdRaw !== null && !originalFileId) return readError('INVALID_REQUEST', 'originalFileId が不正です', 400)
  const versionRaw = query.get('version')
  const version = versionRaw === null ? undefined : revisionNumber(versionRaw)
  if (versionRaw !== null && !version) return readError('INVALID_REQUEST', 'version が不正です', 400)

  const conditions = [
    eq(runs.sourceId, sourceId),
    eq(runs.kind, 'ocr'),
  ]
  if (originalFileId) conditions.push(eq(runs.originalFileId, originalFileId))
  if (version) conditions.push(eq(runs.inputVersion, version))

  const [runRows, allowedSource] = await Promise.all([
    reader.db.select().from(runs).where(and(...conditions))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(100),
    reader.db.select({ id: sources.id }).from(sources)
      .where(and(eq(sources.id, sourceId), reader.canRead)).limit(1),
  ])
  if (!allowedSource.length) return sourceNotFound()
  const ids = runRows.map((run) => run.id)

  const [attemptRows, artifactRows] = ids.length
    ? await Promise.all([
      reader.db.select({
        id: attempts.id,
        runId: attempts.runId,
        seq: attempts.seq,
        provider: attempts.provider,
        outcome: attempts.outcome,
        result: attempts.result,
        createdAt: attempts.createdAt,
      }).from(attempts).where(inArray(attempts.runId, ids)).orderBy(attempts.seq),
      reader.db.select({
        id: artifacts.id,
        runId: artifacts.runId,
        kind: artifacts.kind,
      }).from(artifacts).where(and(
        inArray(artifacts.runId, ids),
        inArray(artifacts.kind, ['ocr_raw', 'ocr_alto']),
      )),
    ])
    : [[], []]

  const dto = listOcrRunsDtoSchema.parse({
    runs: runRows.map((run) => {
      const raw = artifactRows.find((a) => a.runId === run.id && a.kind === 'ocr_raw')
      const alto = artifactRows.find((a) => a.runId === run.id && a.kind === 'ocr_alto')
      return {
        ...toRunDto(run),
        // result は機械判読の失敗理由コードのみを公開し、予期しない文字列や内部情報は出さない
        failureCode: run.result && /^[a-z0-9_]{1,64}$/.test(run.result) ? run.result : null,
        attempts: attemptRows.filter((a) => a.runId === run.id).map((a) => ({
          id: a.id,
          seq: a.seq,
          provider: a.provider,
          outcome: a.outcome,
          result: a.result,
          createdAt: a.createdAt.toISOString(),
        })),
        rawArtifactId: raw?.id ?? null,
        altoArtifactId: alto?.id ?? null,
        hasArtifacts: Boolean(raw && alto),
      }
    }),
  })
  return Response.json(dto, { headers: privateHeaders })
})
