import { createHash } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import type { Actor } from '../auth/auth.ts'
import { canAdoptRevision, canEditRevision, mayRead } from '../auth/auth.ts'
import { user } from '../auth/schema.ts'
import { artifactAdoptions, artifacts, editorialSeries, sourceRevisions, sources } from '../db/schema.ts'
import type { Database } from '../auth/auth.ts'

type Failure = { status: number, code: string, message: string, currentHeadArtifactId?: string | null }
type Result<T> = { ok: true, value: T } | ({ ok: false } & Failure)

// トランザクション内でこれを投げると必ずROLLBACKし、外側で Result に変換する（部分COMMITの防止）
class AbortOperationError extends Error {
  readonly failure: Failure

  constructor(failure: Failure) {
    super(failure.code)
    this.failure = failure
  }
}

function isUniqueViolation(error: unknown) {
  let current: unknown = error
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    if ('code' in current && current.code === '23505') return true
    current = 'cause' in current ? current.cause : undefined
  }
  return false
}

export type SaveRevisionInput = {
  actor: Actor
  baseArtifactId: string
  text: string
  baseVersionId: string | null
  marks?: import('@siso-den/shared').EditorialMark[]
}

// 校訂の保存: 基礎 ocr_alto ごとに1本の直線系列を対象に、OCC（baseVersionId 一致時のみ）で新しい ocr_revised を作る
export async function createEditorialRevision(
  db: Database,
  input: SaveRevisionInput,
): Promise<Result<typeof artifacts.$inferSelect>> {
  try {
    const row = await db.transaction(async (tx) => {
      const [found] = await tx.select({ artifact: artifacts, visibility: sources.visibility }).from(artifacts)
        .innerJoin(sources, eq(sources.id, artifacts.sourceId))
        .where(eq(artifacts.id, input.baseArtifactId))
      if (!found || !mayRead(input.actor, found.visibility)) {
        throw new AbortOperationError({ status: 404, code: 'NOT_FOUND', message: '対象のOCR成果が見つかりません' })
      }
      if (found.artifact.kind !== 'ocr_alto') {
        throw new AbortOperationError({ status: 400, code: 'INVALID_BASE_ARTIFACT', message: '校訂の基礎にはALTO成果を指定してください' })
      }
      // 採用と同じ順序で史料・利用者をロックし、公開範囲と権限の最新値で再判定する。
      const [lockedSource] = await tx.select({ visibility: sources.visibility }).from(sources)
        .where(eq(sources.id, found.artifact.sourceId)).for('share')
      const [actor] = await tx.select({ id: user.id, role: user.role, stopped: user.stopped }).from(user)
        .where(eq(user.id, input.actor.id)).for('share')
      if (!lockedSource || !canEditRevision(actor, lockedSource.visibility)) {
        throw new AbortOperationError({ status: 403, code: 'FORBIDDEN', message: '校訂の編集には研究者またはオーナー権限が必要です' })
      }

      await tx.insert(editorialSeries).values({
        sourceArtifactId: found.artifact.id,
        sourceId: found.artifact.sourceId,
      }).onConflictDoNothing()
      // 系列行を FOR UPDATE でロックし、直列化してからheadを比較する（短時間ロック・DB-F）
      const [series] = await tx.select().from(editorialSeries)
        .where(eq(editorialSeries.sourceArtifactId, found.artifact.id)).for('update')
      const currentHead = series?.currentArtifactId ?? null
      if (currentHead !== input.baseVersionId) {
        throw new AbortOperationError({
          status: 409,
          code: 'REVISION_CONFLICT',
          message: 'ほかの編集によって新しい校訂版が保存されています',
          currentHeadArtifactId: currentHead,
        })
      }

      // Workerの成果確定と同じアドバイザリロックの名前空間で版別通番を採番し、一意制約の競合を防ぐ
      await tx.execute(sql`select pg_advisory_xact_lock(73901, hashtext(${`${found.artifact.sourceId}:${found.artifact.outputVersion}`}::text))`)
      const seqResult = await tx.execute<{ base: string | number }>(
        sql`select coalesce(max(seq), 0) + 1 as base from siso.artifacts where source_id = ${found.artifact.sourceId} and output_version = ${found.artifact.outputVersion}`,
      )
      const seq = Number(seqResult.rows[0]?.base ?? 1)

      // AI-G8: NFC等の正規化・改行変換・トリムを一切せず、渡された文字列のUTF-8バイト列をそのまま保存・ハッシュする
      const textSha256 = createHash('sha256').update(input.text, 'utf8').digest('hex')
      const baseBody = found.artifact.body as Record<string, unknown>
      const [created] = await tx.insert(artifacts).values({
        kind: 'ocr_revised',
        runId: null,
        sourceId: found.artifact.sourceId,
        outputVersion: found.artifact.outputVersion,
        seq,
        origin: 'human',
        parentArtifactId: input.baseVersionId ?? found.artifact.id,
        editedBy: input.actor.id,
        adopted: false,
        body: {
          text: input.text,
          textSha256,
          textRepresentation: 'utf8-text',
          baseArtifactId: found.artifact.id,
          sourceRunId: found.artifact.runId,
          ...(typeof baseBody.inputOriginalFileId === 'string' ? { inputOriginalFileId: baseBody.inputOriginalFileId } : {}),
          ...(typeof baseBody.engineVersion === 'string' ? { engineVersion: baseBody.engineVersion } : {}),
          // 組版注釈は text とは別キーにのみ保持し、正本テキスト・採用本文には一切混入させない
          ...(input.marks && input.marks.length ? { marks: input.marks } : {}),
        },
      }).returning()

      await tx.update(editorialSeries)
        .set({ currentArtifactId: created.id, updatedAt: new Date() })
        .where(eq(editorialSeries.sourceArtifactId, found.artifact.id))
      return created
    })
    return { ok: true, value: row }
  } catch (error) {
    if (error instanceof AbortOperationError) return { ok: false, ...error.failure }
    throw error
  }
}

export type AdoptInput = {
  actor: Actor
  artifactId: string
  expectedSourceVersion: number
}

// 正式採用: 校訂版 ocr_revised を元に source_revisions の新版を作り、来歴・adopted フラグと同時に確定する
export async function adoptEditorialRevision(db: Database, input: AdoptInput): Promise<Result<{
  revision: typeof sourceRevisions.$inferSelect
  adoption: typeof artifactAdoptions.$inferSelect
}>> {
  try {
    const value = await db.transaction(async (tx) => {
      const [found] = await tx.select({ artifact: artifacts, visibility: sources.visibility }).from(artifacts)
        .innerJoin(sources, eq(sources.id, artifacts.sourceId))
        .where(eq(artifacts.id, input.artifactId))
      if (!found || !mayRead(input.actor, found.visibility)) {
        throw new AbortOperationError({ status: 404, code: 'NOT_FOUND', message: '対象の校訂版が見つかりません' })
      }
      if (found.artifact.kind !== 'ocr_revised') {
        throw new AbortOperationError({ status: 400, code: 'INVALID_ARTIFACT_KIND', message: '採用できるのは校訂版のみです' })
      }

      // ロック順序: sources → auth_user で固定（デッドロック回避）
      const [lockedSource] = await tx.select().from(sources).where(eq(sources.id, found.artifact.sourceId)).for('update')
      if (!lockedSource || lockedSource.currentVersion !== input.expectedSourceVersion) {
        throw new AbortOperationError({ status: 409, code: 'VERSION_CONFLICT', message: '史料の版が別の更新で進んでいます。最新の状態を確認してください' })
      }

      // 権限喪失と採用の競合を防ぐため、採用者の行を FOR SHARE でロックしてDBの最新の role/stopped で再判定する
      const [actorRow] = await tx.select().from(user).where(eq(user.id, input.actor.id)).for('share')
      const freshActor = actorRow ? { id: actorRow.id, role: actorRow.role, stopped: actorRow.stopped } : undefined
      if (!canAdoptRevision(freshActor, lockedSource.visibility)) {
        throw new AbortOperationError({ status: 403, code: 'FORBIDDEN', message: '現在の権限では採用を実行できません' })
      }

      const [lockedArtifact] = await tx.select().from(artifacts).where(eq(artifacts.id, found.artifact.id))
      if (!lockedArtifact || lockedArtifact.kind !== 'ocr_revised' || lockedArtifact.adopted) {
        throw new AbortOperationError({ status: 409, code: 'ALREADY_ADOPTED', message: 'この校訂版はすでに採用されています' })
      }
      const body = lockedArtifact.body as Record<string, unknown>
      if (typeof body.text !== 'string') {
        throw new AbortOperationError({ status: 400, code: 'INVALID_ARTIFACT', message: '校訂版の本文を確認できませんでした' })
      }

      const nextVersion = lockedSource.currentVersion + 1
      const updatedSources = await tx.update(sources)
        .set({ currentVersion: nextVersion, updatedAt: new Date() })
        .where(eq(sources.id, lockedSource.id)).returning({ id: sources.id })
      if (updatedSources.length !== 1) {
        throw new AbortOperationError({ status: 409, code: 'VERSION_CONFLICT', message: '史料の版更新に失敗しました' })
      }

      const [revision] = await tx.insert(sourceRevisions).values({
        sourceId: lockedArtifact.sourceId,
        version: nextVersion,
        body: body.text,
        metadata: {
          adoptedArtifactId: lockedArtifact.id,
          ...(typeof body.baseArtifactId === 'string' ? { baseArtifactId: body.baseArtifactId } : {}),
          ...(typeof body.sourceRunId === 'string' ? { sourceRunId: body.sourceRunId } : {}),
          origin: 'human',
        },
      }).returning()

      // 採用履歴は source_revisions の新版を参照する複合FKを持つため、新版のINSERT後に挿入する（同一トランザクション内）
      const [adoption] = await tx.insert(artifactAdoptions).values({
        artifactId: lockedArtifact.id,
        sourceId: lockedArtifact.sourceId,
        version: nextVersion,
        createdBy: input.actor.id,
      }).returning()

      const updatedArtifacts = await tx.update(artifacts)
        .set({ adopted: true })
        .where(eq(artifacts.id, lockedArtifact.id)).returning({ id: artifacts.id })
      if (updatedArtifacts.length !== 1) {
        throw new AbortOperationError({ status: 409, code: 'ALREADY_ADOPTED', message: 'この校訂版はすでに採用されています' })
      }

      return { revision, adoption }
    })
    return { ok: true, value }
  } catch (error) {
    if (error instanceof AbortOperationError) return { ok: false, ...error.failure }
    if (isUniqueViolation(error)) {
      return { ok: false, status: 409, code: 'ALREADY_ADOPTED', message: 'この校訂版はすでに採用されています' }
    }
    throw error
  }
}
