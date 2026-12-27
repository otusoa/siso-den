import { eq, sql } from 'drizzle-orm'
import { recordEvaluationReviewRequestSchema, type RecordEvaluationReviewRequest } from '@siso-den/shared'
import { canRequestOcr, mayRead, type Actor, type Database } from '../auth/auth.ts'
import { runs, sources } from '../db/schema.ts'
import { buildEvaluationInput, EvaluationError, verifyFixedInputHashes, type BuildInputRequest } from './input.ts'

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0]

async function lockSourceAndActor(tx: Tx, sourceId: number, actorId: string) {
  const sourceResult = (await tx.execute(
    sql`select visibility from siso.sources where id = ${sourceId} for share`,
  )) as unknown as { rows: { visibility: 'member' | 'researcher' | 'owner' }[] }
  const source = sourceResult.rows[0]
  const userResult = (await tx.execute(
    sql`select id, role, stopped from siso.auth_user where id = ${actorId} for share`,
  )) as unknown as { rows: { id: string; role: string; stopped: boolean }[] }
  const user = userResult.rows[0]
  const actor: Actor | undefined = user ? { id: user.id, role: user.role, stopped: user.stopped } : undefined
  return { source, actor }
}

// 評価Runの受付。重い画像生成はトランザクション外で済ませ、Run登録・入力ハッシュ再照合・Job登録だけを同一Txで行う。
export async function startProductEvaluation(
  db: Database,
  input: { actor: Actor; sourceId: number; request: Omit<BuildInputRequest, 'sourceId'> },
  options: { storageRoot: string },
) {
  const [source] = await db.select({ visibility: sources.visibility }).from(sources)
    .where(eq(sources.id, input.sourceId))
  if (!source || !mayRead(input.actor, source.visibility)) {
    throw new EvaluationError(404, 'NOT_FOUND', '対象の史料が見つかりません')
  }
  if (!canRequestOcr(input.actor, source.visibility)) {
    throw new EvaluationError(403, 'FORBIDDEN', '評価の実行には研究者またはオーナー権限が必要です')
  }

  const manifest = await buildEvaluationInput(db, { ...input.request, sourceId: input.sourceId }, options)

  return db.transaction(async (tx) => {
    const locked = await lockSourceAndActor(tx, input.sourceId, input.actor.id)
    if (!locked.source || !mayRead(locked.actor, locked.source.visibility)) {
      throw new EvaluationError(404, 'NOT_FOUND', '対象の史料が見つかりません')
    }
    if (!canRequestOcr(locked.actor, locked.source.visibility)) {
      throw new EvaluationError(403, 'FORBIDDEN', '評価の実行権限がありません')
    }
    if (!(await verifyFixedInputHashes(tx, manifest))) {
      throw new EvaluationError(409, 'INPUT_CHANGED', '固定した入力が変更されたため登録できません')
    }
    const [run] = await tx.insert(runs).values({
      kind: 'ocr_evaluate',
      sourceId: input.sourceId,
      inputVersion: manifest.inputVersion,
      originalFileId: manifest.originalFileId,
      budgetId: manifest.budgetId,
      status: 'pending',
      createdBy: input.actor.id,
      // 内部の固定Manifest（画像Base64含む）。公開APIでは一切そのまま返さない
      result: JSON.stringify(manifest),
    }).returning()

    const jobResult = (await tx.execute(
      sql`select siso.register_ocr_evaluation_job(${run.id}::uuid) as id`,
    )) as unknown as { rows: { id: string | number | null }[] }
    const jobId = jobResult.rows[0]?.id
    if (jobId === null || jobId === undefined) {
      throw new EvaluationError(503, 'RUN_REGISTRATION_FAILED', '評価Jobを登録できませんでした')
    }
    return run
  })
}

export async function recordEvaluationReview(
  db: Database,
  input: { actor: Actor; artifactId: string; review: RecordEvaluationReviewRequest },
) {
  const review = recordEvaluationReviewRequestSchema.parse(input.review)
  return db.transaction(async (tx) => {
    const foundResult = (await tx.execute(sql`
      select a.id, a.source_id, a.output_version, a.body, s.visibility
      from siso.artifacts a join siso.sources s on s.id = a.source_id
      where a.id = ${input.artifactId} and a.kind = 'ocr_evaluation'
    `)) as unknown as { rows: {
      id: string; source_id: number; output_version: number; visibility: 'member' | 'researcher' | 'owner'
      body: { regions?: { regionId: string; findings: { id: string }[] }[] }
    }[] }
    const found = foundResult.rows[0]
    if (!found || !mayRead(input.actor, found.visibility)) {
      throw new EvaluationError(404, 'NOT_FOUND', '対象の評価成果が見つかりません')
    }
    const locked = await lockSourceAndActor(tx, found.source_id, input.actor.id)
    if (!locked.source || !canRequestOcr(locked.actor, locked.source.visibility)) {
      throw new EvaluationError(403, 'FORBIDDEN', '確認記録の追加には研究者またはオーナー権限が必要です')
    }
    const exists = (found.body.regions ?? []).some(region => region.regionId === review.regionId &&
      region.findings.some(finding => finding.id === review.findingId))
    if (!exists) throw new EvaluationError(404, 'FINDING_NOT_FOUND', '指定した指摘が評価成果に存在しません')

    // 既存の校訂・Worker成果と同じ版別アドバイザリロックで seq を採番し、追記のみで保存する
    await tx.execute(sql`select pg_advisory_xact_lock(73901, hashtext(${`${found.source_id}:${found.output_version}`}::text))`)
    const inserted = (await tx.execute(sql`
      insert into siso.artifacts (source_id, output_version, seq, kind, body, run_id, parent_artifact_id, edited_by, origin, adopted)
      select ${found.source_id}, ${found.output_version}, coalesce(max(seq), 0) + 1,
        'ocr_evaluation_review', ${JSON.stringify(review)}::jsonb, null, ${found.id}, ${input.actor.id}, 'human', false
      from siso.artifacts where source_id = ${found.source_id} and output_version = ${found.output_version}
      returning id, created_at
    `)) as unknown as { rows: { id: string; created_at: Date | string }[] }
    const row = inserted.rows[0]
    return {
      id: row.id,
      ...review,
      createdAt: (row.created_at instanceof Date ? row.created_at : new Date(row.created_at)).toISOString(),
      isOwn: true,
    }
  })
}
