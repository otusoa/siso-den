import { sql } from 'drizzle-orm'
import { defineHandler } from 'nitro'
import { evaluationHistoryDtoSchema } from '@siso-den/shared'
import { z } from 'zod'
import { authorizeSourceReader, privateHeaders, revisionNumber, sourceNotFound } from '../../../auth/source-reader'
import { sources } from '../../../db/schema'
import { C2_RUN_KIND } from '../../../c2/constants'

export default defineHandler(async (event) => {
  const reader = await authorizeSourceReader(event.req)
  if (reader instanceof Response) return reader

  const query = new URL(event.req.url).searchParams
  const sourceId = revisionNumber(event.context.params?.id)
  const version = revisionNumber(query.get('version') ?? undefined)
  const ids = z.object({ ocrRunId: z.uuid(), altoArtifactId: z.uuid() }).safeParse({
    ocrRunId: query.get('ocrRunId'),
    altoArtifactId: query.get('altoArtifactId'),
  })
  if (!sourceId || !version || !ids.success) return sourceNotFound()
  const { ocrRunId, altoArtifactId } = ids.data

  // 認可・基礎ALTOの照合と履歴の取得を同じ問い合わせで行う。
  const { rows } = await reader.db.execute<{
    id: string | null
    artifactId: string | null
    status: string | null
    createdAt: string | null
    lastAttemptAt: string | null
    model: string | null
    promptVersion: string | null
    failureCode: string | null
  }>(sql`
    select history.*
    from ${sources}
    join siso.runs ocr on ocr.source_id = ${sources.id}
      and ocr.id = ${ocrRunId} and ocr.input_version = ${version}
      and ocr.kind = 'ocr' and ocr.status = 'succeeded'
    join siso.artifacts alto on alto.run_id = ocr.id and alto.source_id = ocr.source_id
      and alto.output_version = ocr.input_version and alto.id = ${altoArtifactId} and alto.kind = 'ocr_alto'
    left join lateral (
      select r.id, a.id as "artifactId",
        case when (r.status = 'running' and attempt.meta->>'resultUnknown' = 'true')
          or (r.status = 'failed' and lineage.value->>'failureCode' = 'transfer_unknown')
          then 'unknown' else r.status end as status,
        r.created_at as "createdAt",
        attempt.created_at as "lastAttemptAt",
        coalesce(attempt.meta->>'modelId', case when attempt.provider = 'local-evaluation-mock@v1' then attempt.provider end) as model,
        coalesce(attempt.meta->>'promptVersion', lineage.value->>'promptVersion') as "promptVersion",
        lineage.value->>'failureCode' as "failureCode"
      from siso.runs r
      left join siso.artifacts a on a.run_id = r.id and a.source_id = r.source_id
        and a.output_version = r.input_version and a.kind = 'ocr_evaluation'
      cross join lateral (
        select coalesce(a.body->'manifest',
          case when left(r.result, 1) = '{' then r.result::jsonb end) as value
      ) lineage
      left join lateral (
        select provider, created_at, case when left(result, 1) = '{' then result::jsonb end as meta
        from siso.attempts where run_id = r.id order by seq desc limit 1
      ) attempt on true
      where r.kind in ('ocr_evaluate', ${C2_RUN_KIND}) and r.source_id = ocr.source_id
        and r.input_version = ocr.input_version and r.original_file_id = ocr.original_file_id
        and lineage.value->>'ocrRunId' = ocr.id::text and lineage.value->>'altoArtifactId' = alto.id::text
        and (a.id is null or (
          lineage.value->>'sourceId' = r.source_id::text and lineage.value->>'inputVersion' = r.input_version::text
          and lineage.value->>'originalFileId' = r.original_file_id::text
        ))
    ) history on true
    where ${sources.id} = ${sourceId} and ${reader.canRead}
    order by history."createdAt" desc, history.id desc
  `)
  if (!rows.length) return sourceNotFound()
  return Response.json(evaluationHistoryDtoSchema.parse({
    runs: rows.filter(row => row.id !== null).map(row => ({
      ...row, createdAt: new Date(row.createdAt!).toISOString(),
      lastAttemptAt: row.lastAttemptAt ? new Date(row.lastAttemptAt).toISOString() : null,
    })),
  }), { headers: privateHeaders })
})
