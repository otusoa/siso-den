import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { Actor } from '../auth/auth.ts'
import { canRequestOcr, isOwner, mayRead } from '../auth/auth.ts'
import {
  confirmEvaluationPreviewRequestSchema, createEvaluationPreviewRequestSchema,
  type CreateEvaluationPreviewRequest, type EvaluationPreviewDisplayDto,
} from '@siso-den/shared'
import { canonicalDigest, sha256Hex } from './canon.ts'
import {
  C2_ESTIMATED_COST_CENTS, C2_MAX_REQUEST_CENTS, C2_POLICY_VERSION, C2_PREVIEW_TTL_MS, C2_PRICE_REVISION, C2_RUN_KIND,
} from './constants.ts'
import { buildC2FixedInput, pgQueryExecutor, verifyC2FixedInputInDb } from './fixed-input.ts'
import { evaluatePdp, h4OcrEvalDtoSchema, localInspectH5 } from './pdp.ts'
import { findC2TransferBudget, lockBudgetAccount, reserveInTx } from './budget-ledger.ts'
import { evaluateProviderProfile, latestProfileRevision, profileBodyToPdpProvider, profileEvalRequestFor, type ProfileRow } from './provider-profile.ts'
import { resolveCurrentRights } from './rights.ts'
import { withTx, type Queryable } from './tx.ts'

export class ServiceError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message || code)
    this.name = 'ServiceError'
  }
}

type PreviewRow = {
  id: string
  requested_by: string
  preview_digest: string
  payload_digest: string
  immutable: C2PreviewImmutable
  expires_at: Date | string
  consumed_at: Date | string | null
  consumed_run_id: string | null
  idempotency_key: string | null
}

export type C2PreviewImmutable = {
  canonicalization: 'siso-canon-v1'
  previewVersion: 1
  previewNonce: string
  requestedBy: string
  sourceId: number
  inputVersion: number
  originalFileId: string
  originalSha256: string
  ocrRunId: string
  rawArtifactId: string
  rawBodySha256: string
  altoArtifactId: string
  altoBodySha256: string
  regionsSpec: CreateEvaluationPreviewRequest['targets']
  display: CreateEvaluationPreviewRequest['display']
  paddingX: number
  paddingY: number
  purpose: 'ocr_evaluate'
  promptVersion: string
  manifestPayloadHash: string
  payloadDigest: string
  requestBodySha256: string
  h4Dto: ReturnType<typeof h4OcrEvalDtoSchema.parse>
  h1Classification: { visibility: string; externalTransferDerived: string }
  h5Result: { detectorVersion: string; outcome: string; findingCount: number }
  rightsRevisionIds: string[]
  policyVersion: string
  providerProfileRevisionId: string
  profileKey: string
  profileRevisionNo: number
  gatewayId: string | null
  finalProviderId: string
  modelId: string
  endpointOrigin: string
  apiType: string
  budgetId: string
  priceRevision: string
  estimatedCostCents: number
  maxRequestCents: number
  createdAt: string
  expiresAt: string
}

// 研究者への表示用DTO：Base64・Evidence・内部識別子・秘密を含めない
export function publicPreviewDisplay(immutable: C2PreviewImmutable): EvaluationPreviewDisplayDto {
  return {
    sourceId: immutable.sourceId,
    inputVersion: immutable.inputVersion,
    ocrRunId: immutable.ocrRunId,
    altoArtifactId: immutable.altoArtifactId,
    regions: immutable.h4Dto.regions.map(r => ({ id: r.id, page: r.page, rect: r.rect, text: r.text })),
    gatewayId: immutable.gatewayId,
    finalProviderId: immutable.finalProviderId,
    modelId: immutable.modelId,
    purpose: immutable.purpose,
    priceRevision: immutable.priceRevision,
    estimatedCostCents: immutable.estimatedCostCents,
    maxRequestCents: immutable.maxRequestCents,
    rightsRevisionCount: immutable.rightsRevisionIds.length,
    profileRevisionNo: immutable.profileRevisionNo,
    policyVersion: immutable.policyVersion,
  }
}

export async function writeDecision(
  queryable: Queryable,
  params: { previewId?: string | null; runId?: string | null; attemptId?: string | null; stage: string; allowed: boolean; reasons: string[]; contextObj?: unknown },
): Promise<void> {
  await queryable.query(
    `insert into siso.transfer_decisions (preview_id, run_id, attempt_id, stage, allowed, reason_codes, policy_version, context_sha256)
     values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
    [
      params.previewId ?? null, params.runId ?? null, params.attemptId ?? null, params.stage, params.allowed,
      JSON.stringify(params.reasons.slice(0, 50)), C2_POLICY_VERSION,
      params.contextObj !== undefined ? sha256Hex(JSON.stringify(params.contextObj)) : null,
    ],
  )
}

async function loadFreshActorAndSource(queryable: Queryable, actorId: string, sourceId: number) {
  const uRow = (await queryable.query(`select id, role, stopped from siso.auth_user where id=$1`, [actorId])).rows[0] as Actor | undefined
  const srcRow = (await queryable.query(`select id, visibility from siso.sources where id=$1`, [sourceId])).rows[0] as { id: number; visibility: 'member' | 'researcher' | 'owner' } | undefined
  return { actor: uRow ?? undefined, source: srcRow }
}

function rightsCtxFromProfile(profileKey: string, pb: ProfileRow['body'], purpose: string) {
  return {
    purpose,
    profileKey,
    finalProviderId: pb.finalProvider.id,
    gatewayId: pb.gateway?.id || 'none',
    modelId: pb.modelId,
    processingRegions: pb.finalProvider.processingRegions || [],
    retentionPolicy: pb.finalProvider.retention.inference === 'zero' ? 'zero-retention' : 'limited-retention',
    trainingPolicy: pb.finalProvider.trainingPolicy,
  }
}

export async function createC2Preview(
  pool: Pool,
  sessionActor: Actor,
  sourceId: number,
  rawBody: unknown,
  options: { storageRoot: string },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const parsed = createEvaluationPreviewRequestSchema.safeParse(rawBody)
  if (!parsed.success) return { status: 400, body: { code: 'INVALID_REQUEST' } }
  const req = parsed.data

  const { actor, source } = await loadFreshActorAndSource(pool, sessionActor.id, sourceId)
  if (!actor || !source || !mayRead(actor, source.visibility)) {
    await writeDecision(pool, { stage: 'preview', allowed: false, reasons: ['AUTHZ_DENIED'], contextObj: { sourceId } }).catch(() => {})
    return { status: 404, body: { code: 'NOT_FOUND' } }
  }
  if (!canRequestOcr(actor, source.visibility)) {
    await writeDecision(pool, { stage: 'preview', allowed: false, reasons: ['AUTHZ_DENIED'] }).catch(() => {})
    return { status: 403, body: { code: 'FORBIDDEN' } }
  }

  const budget = await findC2TransferBudget(pool)
  if (!budget) {
    await writeDecision(pool, { stage: 'preview', allowed: false, reasons: ['BUDGET_UNAVAILABLE'] }).catch(() => {})
    return { status: 503, body: { code: 'C2_BUDGET_UNAVAILABLE' } }
  }

  const profRow = await latestProfileRevision(pool, req.profileKey)
  if (!profRow) {
    await writeDecision(pool, { stage: 'preview', allowed: false, reasons: ['PROVIDER_PROFILE_MISSING'] }).catch(() => {})
    return { status: 403, body: { code: 'PROVIDER_PROFILE_NOT_ELIGIBLE', reasons: ['PROVIDER_PROFILE_MISSING'] } }
  }
  const pb = profRow.body
  const profEval = evaluateProviderProfile(profRow, profileEvalRequestFor(pb, req.purpose), Date.now())

  let altoArtifactId = req.altoArtifactId
  if (!altoArtifactId) {
    const altos = (await pool.query(
      `select id from siso.artifacts where run_id=$1 and source_id=$2 and output_version=$3 and kind='ocr_alto'`,
      [req.ocrRunId, sourceId, req.inputVersion],
    )).rows as Array<{ id: string }>
    if (altos.length !== 1) {
      await writeDecision(pool, { stage: 'preview', allowed: false, reasons: ['INVALID_OCR_ARTIFACTS'] }).catch(() => {})
      return { status: 400, body: { code: 'INVALID_OCR_ARTIFACTS' } }
    }
    altoArtifactId = altos[0].id
  }

  let fixed: Awaited<ReturnType<typeof buildC2FixedInput>>
  try {
    fixed = await buildC2FixedInput(pgQueryExecutor(pool), {
      sourceId, inputVersion: req.inputVersion, ocrRunId: req.ocrRunId, altoArtifactId,
      targets: req.targets, display: req.display, paddingX: req.paddingX, paddingY: req.paddingY, budgetId: budget.id,
    }, { storageRoot: options.storageRoot }, pb)
  } catch (cause) {
    const code = (cause as { code?: string })?.code || 'INVALID_EVALUATION_INPUT'
    const status = (cause as { status?: number })?.status || 400
    await writeDecision(pool, { stage: 'preview', allowed: false, reasons: [code] }).catch(() => {})
    return { status: status >= 400 && status < 600 ? status : 400, body: { code } }
  }

  const h5 = localInspectH5(fixed.dto)
  const rights = await resolveCurrentRights(pool, sourceId, [fixed.altoArtifactId], rightsCtxFromProfile(profRow.profile_key, pb, req.purpose), Date.now())
  const budgetRemaining = budget.limit_cents - budget.used_cents - budget.reserved_cents - budget.uncertain_cents
  const budgetAvailable = budgetRemaining >= C2_ESTIMATED_COST_CENTS

  const pdp = evaluatePdp({
    policyVersion: C2_POLICY_VERSION,
    authz: { canView: true, canRequestExternalAi: true },
    purpose: req.purpose,
    rights: rights.effective,
    provider: profileBodyToPdpProvider(pb),
    dataClassification: {
      visibility: source.visibility,
      confidentiality: 'normal',
      externalTransfer: rights.effective.effect === 'permit' ? 'allowed' : 'unknown',
      personalData: 'absent',
    },
    requestedEndpointOrigin: pb.endpointOrigin,
    requestedModel: pb.modelId,
    h5Outcome: h5.outcome,
    estimatedCostCents: C2_ESTIMATED_COST_CENTS,
    priceRevision: C2_PRICE_REVISION,
    budgetAvailable,
    payloadDigest: fixed.payloadDigest,
    expectedPayloadDigest: fixed.payloadDigest,
    previewExpired: false,
    evaluatedAtMs: Date.now(),
  })

  if (!profEval.allowed || !pdp.allowed) {
    const reasons = [...new Set([...(profEval.allowed ? [] : profEval.reasons), ...(pdp.allowed ? [] : pdp.reasons)])]
    await writeDecision(pool, { stage: 'preview', allowed: false, reasons, contextObj: { payloadDigest: fixed.payloadDigest } }).catch(() => {})
    return { status: 403, body: { code: 'TRANSFER_PREVIEW_DENIED', reasons } }
  }

  const now = Date.now()
  const createdAt = new Date(now).toISOString()
  const expiresAt = new Date(now + C2_PREVIEW_TTL_MS).toISOString()
  const immutable: C2PreviewImmutable = {
    canonicalization: 'siso-canon-v1',
    previewVersion: 1,
    previewNonce: randomUUID(),
    requestedBy: actor.id,
    sourceId,
    inputVersion: req.inputVersion,
    originalFileId: fixed.originalFileId,
    originalSha256: fixed.originalSha256,
    ocrRunId: req.ocrRunId,
    rawArtifactId: fixed.rawArtifactId,
    rawBodySha256: fixed.rawBodySha256,
    altoArtifactId: fixed.altoArtifactId,
    altoBodySha256: fixed.altoBodySha256,
    regionsSpec: req.targets,
    display: req.display,
    paddingX: req.paddingX,
    paddingY: req.paddingY,
    purpose: 'ocr_evaluate',
    promptVersion: fixed.manifest.promptVersion,
    manifestPayloadHash: fixed.manifestPayloadHash,
    payloadDigest: fixed.payloadDigest,
    requestBodySha256: fixed.requestBodySha256,
    h4Dto: fixed.dto,
    h1Classification: { visibility: source.visibility, externalTransferDerived: 'allowed' },
    h5Result: { detectorVersion: h5.detectorVersion, outcome: h5.outcome, findingCount: h5.findings.length },
    rightsRevisionIds: rights.currentRevisionIds,
    policyVersion: C2_POLICY_VERSION,
    providerProfileRevisionId: profRow.id,
    profileKey: profRow.profile_key,
    profileRevisionNo: profRow.revision_no,
    gatewayId: pb.gateway?.id || null,
    finalProviderId: pb.finalProvider.id,
    modelId: pb.modelId,
    endpointOrigin: pb.endpointOrigin,
    apiType: pb.apiType,
    budgetId: budget.id,
    priceRevision: C2_PRICE_REVISION,
    estimatedCostCents: C2_ESTIMATED_COST_CENTS,
    maxRequestCents: C2_MAX_REQUEST_CENTS,
    createdAt,
    expiresAt,
  }
  // canonicalDigest が許可しない浮動小数・非整数が紛れていないことを発行前に保証する
  const previewDigest = canonicalDigest(immutable)
  const inserted = (await pool.query(
    `insert into siso.evaluation_previews (id, requested_by, preview_digest, payload_digest, immutable, expires_at)
     values (gen_random_uuid(), $1, $2, $3, $4::jsonb, $5)
     returning id, preview_digest, expires_at`,
    [actor.id, previewDigest, fixed.payloadDigest, JSON.stringify(immutable), expiresAt],
  )).rows[0] as { id: string; preview_digest: string; expires_at: Date | string }
  await writeDecision(pool, { previewId: inserted.id, stage: 'preview', allowed: true, reasons: ['ALLOWED'], contextObj: { previewDigest } }).catch(() => {})

  return {
    status: 201,
    body: {
      previewId: inserted.id,
      previewDigest: inserted.preview_digest,
      expiresAt: new Date(inserted.expires_at).toISOString(),
      display: publicPreviewDisplay(immutable),
    },
  }
}

// Preview取得（応答喪失時のGET照合を兼ねる）。他人のPreviewは存在秘匿でnullを返す。
export async function getC2PreviewStatus(pool: Pool, sessionActor: Actor, previewId: string) {
  const row = (await pool.query(`select * from siso.evaluation_previews where id=$1`, [previewId])).rows[0] as PreviewRow | undefined
  if (!row) return null
  const { actor, source } = await loadFreshActorAndSource(pool, sessionActor.id, row.immutable.sourceId)
  if (!actor || !source || row.requested_by !== actor.id || !mayRead(actor, source.visibility)) return null
  return {
    previewId: row.id,
    previewDigest: row.preview_digest,
    expiresAt: new Date(row.expires_at).toISOString(),
    consumed: row.consumed_at !== null,
    consumedRunId: row.consumed_run_id,
    display: publicPreviewDisplay(row.immutable),
  }
}

class ConfirmReject extends Error {
  constructor(readonly status: number, readonly code: string, readonly reasons?: string[]) { super(code) }
}

const SAME_IDS = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i])

// Consent・実行確定。予算advisory lock → Preview FOR UPDATE → AUTH FOR SHARE → 再評価 → 予約 → Run → Job → consume_preview() を同一Txで実行。
export async function confirmC2Preview(
  pool: Pool,
  params: { previewId: string; actor: Actor; body: unknown; idempotencyKey?: string },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { previewId, actor, idempotencyKey } = params
  if (!/^[0-9a-f-]{36}$/i.test(previewId)) return { status: 404, body: { code: 'PREVIEW_NOT_FOUND' } }
  const parsed = confirmEvaluationPreviewRequestSchema.safeParse(params.body)
  if (!parsed.success) return { status: 400, body: { code: 'INVALID_REQUEST' } }
  if (idempotencyKey && (idempotencyKey.length < 8 || idempotencyKey.length > 128)) {
    return { status: 400, body: { code: 'INVALID_IDEMPOTENCY_KEY' } }
  }
  const presentedDigest = parsed.data.previewDigest

  // 冪等キー事前照合（同じPreviewの再試行のみ既存Runを返す）
  if (idempotencyKey) {
    const ex = (await pool.query(`select id, requested_by, consumed_run_id from siso.evaluation_previews where idempotency_key=$1`, [idempotencyKey])).rows[0] as
      { id: string; requested_by: string; consumed_run_id: string | null } | undefined
    if (ex) {
      if (ex.id !== previewId || ex.requested_by !== actor.id) return { status: 409, body: { code: 'IDEMPOTENCY_KEY_CONFLICT' } }
      if (ex.consumed_run_id) return { status: 200, body: { runId: ex.consumed_run_id } }
    }
  }

  const runId = randomUUID()
  let outcome: { status: number; runId: string } | { replay: true; runId: string }
  try {
    outcome = await withTx(pool, async (tx) => {
      const budget = await findC2TransferBudget(tx)
      if (!budget) throw new ConfirmReject(503, 'C2_BUDGET_UNAVAILABLE')
      await lockBudgetAccount(tx, budget.id) // 先に予算ロック（デッドロック防止の固定順序）

      // evaluation_previews への直接UPDATE権限を与えていないため行ロックは張らず、最後の consume_preview() 条件付きUPDATEで原子直列化する
      const p = (await tx.query(`select * from siso.evaluation_previews where id=$1`, [previewId])).rows[0] as PreviewRow | undefined
      if (!p) throw new ConfirmReject(404, 'PREVIEW_NOT_FOUND')
      if (p.consumed_at) {
        if (idempotencyKey && p.idempotency_key === idempotencyKey && p.requested_by === actor.id && p.consumed_run_id) {
          return { replay: true as const, runId: p.consumed_run_id }
        }
        throw new ConfirmReject(409, 'ALREADY_CONSUMED')
      }
      if (actor.id !== p.requested_by || p.immutable.requestedBy !== actor.id) throw new ConfirmReject(403, 'CONSENT_ACTOR_MISMATCH')
      if (presentedDigest !== p.preview_digest || canonicalDigest(p.immutable) !== p.preview_digest) throw new ConfirmReject(409, 'PREVIEW_DIGEST_MISMATCH')
      const expOk = (await tx.query(`select (expires_at > now()) as ok from siso.evaluation_previews where id=$1`, [previewId])).rows[0] as { ok: boolean }
      if (!expOk.ok) throw new ConfirmReject(410, 'PREVIEW_EXPIRED')

      // AUTH再評価（行を共有ロックし最新 role/stopped/visibility を参照）
      const srcRow = (await tx.query(`select visibility from siso.sources where id=$1 for share`, [p.immutable.sourceId])).rows[0] as { visibility: 'member' | 'researcher' | 'owner' } | undefined
      const uRow = (await tx.query(`select id, role, stopped from siso.auth_user where id=$1 for share`, [actor.id])).rows[0] as Actor | undefined
      const freshActor: Actor | undefined = uRow ? { id: uRow.id, role: uRow.role, stopped: uRow.stopped } : undefined
      if (!srcRow || !mayRead(freshActor, srcRow.visibility) || !canRequestOcr(freshActor, srcRow.visibility)) throw new ConfirmReject(403, 'AUTHZ_REVOKED')

      const imm = p.immutable
      // Profile：ピン止めされたRevisionの実在と、profileKeyの最新Revisionが当時のままかを確認
      const pinnedProf = (await tx.query(`select id, profile_key, revision_no, body, content_sha256 from siso.provider_profile_revisions where id=$1`, [imm.providerProfileRevisionId])).rows[0] as ProfileRow | undefined
      const latestProf = await latestProfileRevision(tx, imm.profileKey)
      if (!pinnedProf || !latestProf || latestProf.id !== imm.providerProfileRevisionId) throw new ConfirmReject(409, 'PROVIDER_PROFILE_REVISION_CHANGED')
      if (canonicalDigest(pinnedProf.body) !== pinnedProf.content_sha256) throw new ConfirmReject(409, 'PROVIDER_PROFILE_REVISION_CHANGED')
      const pb = pinnedProf.body
      if (!evaluateProviderProfile(pinnedProf, profileEvalRequestFor(pb, imm.purpose), Date.now()).allowed) {
        throw new ConfirmReject(403, 'PROVIDER_PROFILE_NO_LONGER_ELIGIBLE')
      }

      // 固定入力・H4 DTO・実HTTP bodyハッシュ再照合（DB内で検証可能な範囲を同一Txで確認）
      const dto = h4OcrEvalDtoSchema.parse(imm.h4Dto)
      const okFixed = await verifyC2FixedInputInDb(tx, { ...imm, h4Dto: dto }, pb)
      if (!okFixed || canonicalDigest(dto) !== imm.payloadDigest) throw new ConfirmReject(409, 'INPUT_OR_PAYLOAD_CHANGED')

      const rightsNow = await resolveCurrentRights(tx, imm.sourceId, [imm.altoArtifactId], rightsCtxFromProfile(imm.profileKey, pb, imm.purpose), Date.now())
      if (!SAME_IDS(rightsNow.currentRevisionIds, imm.rightsRevisionIds)) throw new ConfirmReject(409, 'RIGHTS_REVISION_CHANGED')
      if (rightsNow.effective.effect !== 'permit' || rightsNow.effective.graphInvalid) throw new ConfirmReject(403, 'RIGHTS_NO_LONGER_PERMITTED')

      if (imm.priceRevision !== C2_PRICE_REVISION || imm.estimatedCostCents !== C2_ESTIMATED_COST_CENTS || imm.maxRequestCents !== C2_MAX_REQUEST_CENTS) {
        throw new ConfirmReject(409, 'PRICE_REVISION_CHANGED')
      }
      const pdp = evaluatePdp({
        policyVersion: C2_POLICY_VERSION,
        authz: { canView: true, canRequestExternalAi: true },
        purpose: imm.purpose,
        rights: rightsNow.effective,
        provider: profileBodyToPdpProvider(pb),
        dataClassification: { confidentiality: 'normal', externalTransfer: 'allowed', personalData: 'absent' },
        requestedEndpointOrigin: pb.endpointOrigin,
        requestedModel: pb.modelId,
        h5Outcome: localInspectH5(dto).outcome,
        estimatedCostCents: imm.estimatedCostCents,
        priceRevision: imm.priceRevision,
        budgetAvailable: true,
        payloadDigest: imm.payloadDigest,
        expectedPayloadDigest: imm.payloadDigest,
        previewExpired: false,
        evaluatedAtMs: Date.now(),
      })
      if (!pdp.allowed || pdp.policyVersion !== imm.policyVersion) throw new ConfirmReject(403, 'PDP_NO_LONGER_ALLOWED', pdp.reasons)

      // 予約行（budget_reservations.run_id）が runs.id を参照するFKを持つため、Run行を先にINSERTしてから予約を作成する。
      // いずれかの後段処理が失敗しても同一Tx内のため Run・予約・Job・消費は全てROLLBACKされる。
      const backpointer = JSON.stringify({
        c2PreviewId: previewId, previewDigest: p.preview_digest, ocrRunId: imm.ocrRunId, altoArtifactId: imm.altoArtifactId, promptVersion: imm.promptVersion,
      })
      await tx.query(
        `insert into siso.runs (id, kind, source_id, input_version, original_file_id, budget_id, status, created_by, result)
         values ($1, $2, $3, $4, $5, $6, 'pending', $7, $8)`,
        [runId, C2_RUN_KIND, imm.sourceId, imm.inputVersion, imm.originalFileId, budget.id, actor.id, backpointer],
      )
      const reservation = await reserveInTx(tx, {
        budgetId: budget.id, runId, estimateCents: imm.estimatedCostCents, maxRequestCents: imm.maxRequestCents,
      })
      if (!reservation.ok) throw new ConfirmReject(reservation.code === 'budget_denied' ? 409 : 503, 'BUDGET_RESERVATION_FAILED', [reservation.code])

      const job = await tx.query(`select siso.register_c2_transfer_job($1::uuid, $2) as id`, [runId, `c2-transfer:${previewId}`])
      if (!job.rows[0]?.id) throw new Error('c2_job_registration_returned_null_rollback')

      // SECURITY DEFINER の consume_preview() で消費。FALSE なら例外を投げて Run/Job/予約を全部ROLLBACKする。
      const consumed = await tx.query(`select siso.consume_preview($1::uuid, $2, $3, $4::uuid, $5) as ok`, [previewId, actor.id, p.preview_digest, runId, idempotencyKey ?? null])
      if (consumed.rows[0]?.ok !== true) throw new Error('consent_consumption_failed_rollback_all')

      await writeDecision(tx, { previewId, runId, stage: 'confirm', allowed: true, reasons: ['ALLOWED'], contextObj: { previewDigest: p.preview_digest } })
      return { status: 201, runId }
    })
  } catch (err) {
    // ROLLBACK完了後の別接続トランザクションで拒否Decisionだけを残す（同一Tx内INSERTはROLLBACKで消えるため）
    if (err instanceof Error && err.message === 'consent_consumption_failed_rollback_all') {
      const st = (await pool.query(`select requested_by, consumed_run_id, idempotency_key, (expires_at > now()) as unexpired from siso.evaluation_previews where id=$1`, [previewId])).rows[0] as
        { requested_by: string; consumed_run_id: string | null; idempotency_key: string | null; unexpired: boolean } | undefined
      if (st?.consumed_run_id) {
        if (idempotencyKey && st.idempotency_key === idempotencyKey && st.requested_by === actor.id) {
          return { status: 200, body: { runId: st.consumed_run_id } }
        }
        await writeDecision(pool, { previewId, stage: 'confirm', allowed: false, reasons: ['ALREADY_CONSUMED'] }).catch(() => {})
        return { status: 409, body: { code: 'ALREADY_CONSUMED' } }
      }
      if (st && !st.unexpired) {
        await writeDecision(pool, { previewId, stage: 'confirm', allowed: false, reasons: ['PREVIEW_EXPIRED'] }).catch(() => {})
        return { status: 410, body: { code: 'PREVIEW_EXPIRED' } }
      }
    }
    if (err instanceof ConfirmReject) {
      await writeDecision(pool, { previewId, stage: 'confirm', allowed: false, reasons: [err.code, ...(err.reasons ?? [])] }).catch(() => {})
      return { status: err.status, body: { code: err.code } }
    }
    const code = String((err as { code?: string })?.code || '')
    if (code === '23505') {
      await writeDecision(pool, { previewId, stage: 'confirm', allowed: false, reasons: ['CONCURRENT_CONSUMPTION_CONFLICT'] }).catch(() => {})
      return { status: 409, body: { code: 'ALREADY_CONSUMED' } }
    }
    throw err
  }

  if ('replay' in outcome) return { status: 200, body: { runId: outcome.runId } }
  return { status: outcome.status, body: { runId: outcome.runId } }
}

export { isOwner }
