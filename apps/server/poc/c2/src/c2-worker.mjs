import { randomUUID } from 'node:crypto'
import { canRequestOcr, mayRead } from './auth-guards.mjs'
import { readEvaluation } from '../../../src/evaluation/results.ts'
import { canonicalDigest, sha256Utf8 } from './canon.mjs'
import { buildH4OcrEvalDto, localInspectH5, evaluatePdp, POLICY_VERSION } from './pdp.mjs'
import { evaluateEffectiveRights } from './rights.mjs'
import { evaluateProviderProfile, checkReportedModel } from './provider-profile.mjs'
import { guardedFetchSend } from './guarded-fetch.mjs'
import { transitionCostInTx, getReservationForRun, appendCostAdjustmentInTx } from './budget-safe.mjs'
import { buildRequestBodyWithAdapter, computeFixedPayload } from './c2-service.mjs'
import { usdToReservedCents } from '../../../src/evaluation/providers/common.ts'

// 診断ログ（Pino相当）が失敗・消失しても業務制御・来歴に影響させない
export function safeDiagLog(logger, code, fields = {}) {
  try { logger?.info?.({ code, ...fields }, code) } catch { /* ログ障害は業務制御に伝播させない */ }
}

async function withTx(pool, fn) {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const out = await fn(client)
    await client.query('commit')
    client.release()
    return out
  } catch (err) {
    await client.query('rollback').catch(() => {})
    client.release()
    throw err
  }
}

async function appendEvent(tx, attemptId, commState, costState, meta = {}) {
  await tx.query(
    `insert into c2_poc.attempt_events (attempt_id, event_seq, comm_state, cost_state, meta) select $1, coalesce(max(event_seq),0)+1, $2, $3, $4::jsonb from c2_poc.attempt_events where attempt_id=$1`,
    [attemptId, commState, costState, JSON.stringify(meta)],
  )
}

async function markRunFailed(tx, runId, code) {
  await tx.query(
    `update siso.runs set status='failed', finalized_at=now(), result=$2 where id=$1 and status in ('pending','running')`,
    [runId, JSON.stringify({ failureCode: code })],
  )
}

async function loadBundle(queryable, runId) {
  const r = (await queryable.query(
    `select r.id as run_id, r.status as run_status, r.created_by, r.source_id, r.budget_id, p.id as preview_id, p.preview_digest, p.immutable, p.expires_at
     from siso.runs r join c2_poc.previews p on p.consumed_run_id = r.id where r.id=$1`,
    [runId],
  )).rows[0]
  return r || null
}

async function recheckAuth(tx, bundle) {
  const src = (await tx.query(`select visibility from siso.sources where id=$1 for share`, [bundle.source_id])).rows[0]
  const u = (await tx.query(`select id, role, stopped from siso.auth_user where id=$1 for share`, [bundle.created_by])).rows[0]
  const actor = u && { id: u.id, role: u.role, stopped: u.stopped }
  return Boolean(src && mayRead(actor, src.visibility) && canRequestOcr(actor, src.visibility))
}

async function latestRightsEvaluation(tx, imm) {
  const rows = (await tx.query(`select * from c2_poc.rights_revisions where subject_key=$1 order by revision_no desc`, [`source:${imm.sourceId}`])).rows
  // 対象subjectの最新版だけで評価（履歴に残る旧版を重複評価しない）
  const latestRevNo = rows[0]?.revision_no ?? -1
  const currentRows = rows.filter((r) => r.revision_no === latestRevNo)
  const currentIds = currentRows.map((r) => r.id).sort()
  const pinnedSorted = [...imm.rightsRevisionIds].sort()
  const sameVersions = currentIds.length === pinnedSorted.length && currentIds.every((v, i) => v === pinnedSorted[i])
  const ctx = { purpose: imm.purpose, profileKey: imm.profileKey, finalProviderId: imm.finalProviderId, gatewayId: imm.gatewayId, modelId: imm.modelId, processingRegions: ['jp'], retentionPolicy: 'zero-retention', trainingPolicy: 'not-used' }
  const eff = evaluateEffectiveRights({ subjectKeys: [`source:${imm.sourceId}`], revisions: currentRows, cycleNodes: [], missingParents: [] }, ctx, Date.now())
  return { currentIds, sameVersions, eff }
}

async function latestProfileEvaluation(tx, imm) {
  const row = (await tx.query(`select * from c2_poc.provider_profiles where profile_key=$1 order by revision_no desc limit 1`, [imm.profileKey])).rows[0]
  if (!row) return { row: null, sameVersion: false, evalRes: { allowed: false } }
  const b = row.body
  const evalRes = evaluateProviderProfile(row, { endpointOrigin: b.endpointOrigin, apiType: b.apiType, modelId: b.modelId, purpose: imm.purpose, dataClassification: 'normal', requireZdr: true, requiredRegions: ['jp'] }, Date.now())
  return { row, sameVersion: row.id === imm.providerProfileRevisionId, evalRes }
}

function makePdpContext({ imm, rightsEff, profBody, h5Outcome, payloadDigest, authzOk, nowMs }) {
  const due = [profBody.reviewDueAtMs, profBody.finalProvider?.reviewDueAtMs, ...(profBody.route === 'gateway' ? [profBody.gateway?.reviewDueAtMs] : [])].filter((x) => Number.isSafeInteger(x))
  return {
    policyVersion: POLICY_VERSION,
    authz: { canView: authzOk, canRequestExternalAi: authzOk },
    purpose: imm.purpose,
    rights: rightsEff,
    provider: {
      profileVerified: Array.isArray(profBody.unverifiedFields) && profBody.unverifiedFields.length === 0,
      endpointOrigin: profBody.endpointOrigin, modelId: profBody.modelId, reviewDueAtMs: due.length ? Math.min(...due) : 0,
      retentionPolicy: profBody.finalProvider?.retention?.inference === 'zero' ? 'zero-retention' : 'limited-retention',
      trainingPolicy: profBody.finalProvider?.trainingPolicy || 'unknown', zdrRequired: true,
      zdrEnabled: profBody.finalProvider?.zdrEnabled === true && (profBody.route !== 'gateway' || profBody.gateway?.zdrEnabled === true),
      processingRegions: profBody.finalProvider?.processingRegions || [], requiredRegions: [],
      allowedPurposes: profBody.allowedPurposes || [], gateway: { id: profBody.gateway?.id || 'none', verified: profBody.route === 'direct' ? true : profBody.gateway?.verified === true },
      finalProvider: { id: profBody.finalProvider?.id, verified: profBody.finalProvider?.verified === true },
    },
    dataClassification: { visibility: 'restricted', confidentiality: 'normal', externalTransfer: rightsEff.effect === 'permit' ? 'allowed' : 'unknown', personalData: 'absent' },
    requestedEndpointOrigin: profBody.endpointOrigin, requestedModel: profBody.modelId, h5Outcome,
    estimatedCostCents: imm.estimatedCostCents, priceRevision: imm.priceRevision, budgetAvailable: true,
    payloadDigest, expectedPayloadDigest: imm.payloadDigest, previewExpired: false, evaluatedAtMs: nowMs,
  }
}

// PoC Workerの1回実行。外部HTTP中はDBトランザクション・行ロックを一切保持しない。
export async function processRun({ pool, runId, apiKey, timeoutMs = 8000, resolver, transport, debugCrashAfter, signal, logger, hooks = {} }) {
  const diag = (code, fields) => safeDiagLog(logger, code, fields)
  diag('worker_enter', { runId })

  // 既存Attemptの状態による回収判定（再送しない）
  const priorAction = await withTx(pool, async (tx) => {
    const bundle = await loadBundle(tx, runId)
    if (!bundle) return { done: true, result: { httpSent: false, code: 'RUN_OR_PREVIEW_NOT_FOUND' } }
    const att = (await tx.query(`select id, outcome from siso.attempts where run_id=$1 order by seq desc limit 1`, [runId])).rows[0]
    if (!att) {
      if (!['pending', 'running'].includes(bundle.run_status)) {
        // 取消等で未送信のまま終了したRunは、残った予約を全額返却する
        if (bundle.run_status === 'cancelled') {
          const r = await getReservationForRun(tx, runId)
          if (r && r.state === 'reserved') await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'run_cancelled_before_dispatch' })
        }
        return { done: true, result: { httpSent: false, code: `RUN_ALREADY_${bundle.run_status}` } }
      }
      return { bundle }
    }
    if (att.outcome === 'send_pending') {
      // pre-dispatchレコードcommit後・dispatch_started commit前に停止していた場合のみ、未送信が確定するため全額返却
      await tx.query(`update siso.attempts set outcome='failed_before_dispatch' where id=$1 and outcome='send_pending'`, [att.id])
      await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'crashed_after_pre_record_before_dispatch_commit' })
      await appendEvent(tx, att.id, 'failed_before_dispatch', 'released', { recovered: true })
      await markRunFailed(tx, runId, 'failed_before_dispatch')
      return { done: true, result: { httpSent: false, commState: 'failed_before_dispatch', recovered: true, attemptId: att.id } }
    }
    if (att.outcome === 'dispatch_started') {
      // dispatch_started commit後のcrashは未送信の確証がないためunknown・保守uncertain
      await tx.query(`update siso.attempts set outcome='unknown' where id=$1 and outcome='dispatch_started'`, [att.id])
      await transitionCostInTx(tx, { runId, targetCostState: 'uncertain', reason: 'crash_after_dispatch_started_commit' })
      await appendEvent(tx, att.id, 'unknown', 'uncertain', { recovered: true })
      await markRunFailed(tx, runId, 'transfer_unknown')
      return { done: true, result: { httpSent: false, commState: 'unknown', recovered: true, attemptId: att.id } }
    }
    if (att.outcome === 'response_received') {
      const res = await getReservationForRun(tx, runId)
      if (res && res.state === 'reserved') {
        // 応答受信済みだが結果確定前に落ちた：通信状態と費用状態を分けて維持（response_received + uncertain）
        await transitionCostInTx(tx, { runId, targetCostState: 'uncertain', reason: 'response_received_but_settlement_not_completed' })
        await appendEvent(tx, att.id, 'response_received', 'uncertain', { recovered: true })
        await markRunFailed(tx, runId, 'response_or_usage_unconfirmed')
        return { done: true, result: { httpSent: false, commState: 'response_received', costState: 'uncertain', recovered: true, attemptId: att.id } }
      }
    }
    // その他（denied / failed_before_dispatch / unknown / 精算済みresponse_received）は再送せず終端扱い
    if (bundle.run_status === 'running' || bundle.run_status === 'pending') await markRunFailed(tx, runId, 'recovered_terminal_without_success')
    return { done: true, result: { httpSent: false, alreadyTerminal: att.outcome, attemptId: att.id } }
  })
  if (priorAction.done) return priorAction.result
  const bundle = priorAction.bundle
  const imm = bundle.immutable

  // 初回preflight：AUTH・入力再構成・版再確認
  const preflight = await withTx(pool, async (tx) => {
    const authOk = await recheckAuth(tx, bundle)
    if (!authOk) {
      const ins = await tx.query(`insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result) values ($1,1,'c2-poc','denied',0,$2::text) returning id`, [runId, JSON.stringify({ reasonCodes: ['AUTHZ_REVOKED'] })])
      await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'auth_revoked' })
      await appendEvent(tx, ins.rows[0].id, 'denied', 'released', { reason: 'auth_revoked' })
      await markRunFailed(tx, runId, 'permission_denied')
      return { ok: false, result: { httpSent: false, code: 'permission_denied', commState: 'denied' } }
    }
    const fixed = await computeFixedPayload(tx, { sourceId: imm.sourceId, inputVersion: imm.inputVersion, ocrRunId: imm.ocrRunId, altoArtifactId: imm.altoArtifactId, regionsSpec: imm.regionsSpec })
    const hashesMatch = fixed.ok && fixed.originalSha256 === imm.originalSha256 && fixed.rawBodySha256 === imm.rawBodySha256 && fixed.altoBodySha256 === imm.altoBodySha256 && canonicalDigest(fixed.dto) === imm.payloadDigest
    if (!hashesMatch) {
      await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'fixed_input_changed' })
      await markRunFailed(tx, runId, 'input_changed')
      return { ok: false, result: { httpSent: false, code: 'input_changed', commState: 'denied' } }
    }
    const prof = await latestProfileEvaluation(tx, imm)
    const rights = await latestRightsEvaluation(tx, imm)
    const price = (await tx.query(`select version from c2_poc.price_master_current where scope=$1`, [imm.priceScope])).rows[0]?.version
    const h5 = localInspectH5(fixed.dto)
    if (prof.row) {
      const pdp = evaluatePdp(makePdpContext({ imm, rightsEff: rights.eff, profBody: prof.row.body, h5Outcome: h5.outcome, payloadDigest: imm.payloadDigest, authzOk: true, nowMs: Date.now() }))
      if (!prof.sameVersion || !prof.evalRes.allowed || !rights.sameVersions || !pdp.allowed || price !== imm.priceRevision) {
        await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'version_or_policy_changed_at_worker' })
        await markRunFailed(tx, runId, 'preconditions_changed')
        return { ok: false, result: { httpSent: false, code: 'preconditions_changed', commState: 'denied' } }
      }
      return { ok: true, dto: fixed.dto, profBody: prof.row.body, profRow: prof.row }
    }
    return { ok: false, result: { httpSent: false, code: 'profile_missing' } }
  })
  if (!preflight.ok) return preflight.result

  const url = `${imm.endpointOrigin}/inference/openai/v1/chat/completions`
  const body = buildRequestBodyWithAdapter(preflight.dto, preflight.profBody)
  const expected = {
    endpointOrigin: imm.endpointOrigin, endpointPath: '/inference/openai/v1/chat/completions', requestBodySha256: imm.requestBodySha256,
    modelId: imm.modelId, providerProfileRevisionId: imm.providerProfileRevisionId, gatewayId: imm.gatewayId, finalProviderId: imm.finalProviderId,
    rightsRevisionIds: imm.rightsRevisionIds, policyVersion: imm.policyVersion, previewId: bundle.preview_id, previewDigest: bundle.preview_digest,
    payloadDigest: imm.payloadDigest, estimatedCostCents: imm.estimatedCostCents,
  }

  const policyEval = async () => withTx(pool, async (tx) => {
    const authOk = await recheckAuth(tx, bundle)
    const prof = await latestProfileEvaluation(tx, imm)
    const rights = await latestRightsEvaluation(tx, imm)
    if (!prof.row || !prof.sameVersion || !rights.sameVersions) return { allowed: false, outcomeKind: 'version_changed', reasons: ['REVISION_CHANGED'], policyVersion: POLICY_VERSION }
    return evaluatePdp(makePdpContext({ imm, rightsEff: rights.eff, profBody: prof.row.body, h5Outcome: localInspectH5(preflight.dto).outcome, payloadDigest: imm.payloadDigest, authzOk: authOk, nowMs: Date.now() }))
  })

  const g = await guardedFetchSend({
    pool, runId, previewId: bundle.preview_id, method: 'POST', url, headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body, expected, apiKey, timeoutMs, signal, resolver, transport, policyEval,
    preAuthCheck: async (tx) => recheckAuth(tx, bundle),
    debugCrashAfter,
  })

  if (!g.ok) {
    // Guardedが状態を既に遷移済み。Runの失敗終端だけを整合させる（既に失敗済みなら上書きしない）
    await withTx(pool, async (tx) => {
      const r = await getReservationForRun(tx, runId)
      if (g.code === 'PRE_DISPATCH_RECORD_COMMIT_FAILED' && r && r.state === 'reserved') await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'pre_record_failed_cleanup' })
      const code = g.commState === 'unknown' ? 'transfer_unknown' : (g.code || 'transfer_denied').toLowerCase().slice(0, 60)
      await markRunFailed(tx, runId, code)
    })
    return { httpSent: g.httpSent, commState: g.commState || (g.httpSent ? 'response_received' : 'denied'), code: g.code, attemptId: g.attemptId }
  }

  // 応答受信後の検証・Usage・精算・Artifact/Provenance確定（1つのDB Tx）
  let json = null
  try { json = JSON.parse(g.bodyText) } catch {}
  const pb = preflight.profBody
  const modelCheck = checkReportedModel(pb, json?.model)
  const usage = json?.usage || {}
  const validUsage = Number.isFinite(usage.prompt_tokens) && usage.prompt_tokens >= 0 && Number.isFinite(usage.completion_tokens) && usage.completion_tokens >= 0
  const chargedCents = Number.isFinite(usage.cost) && usage.cost >= 0 ? usdToReservedCents(usage.cost) : (validUsage ? 5 : 0)
  const content = json?.choices?.[0]?.message?.content ?? ''
  const evaluation = readEvaluation(typeof content === 'string' ? content : '', preflight.dto.regions)
  const validEvaluation = evaluation.length > 0 && evaluation.every((r) => r.state === 'evaluated')

  const completion = await withTx(pool, async (tx) => {
    const run = (await tx.query(`select status from siso.runs where id=$1 for update`, [runId])).rows[0]
    // 予約の reserved -> settled 遷移を勝者1回だけに絞り、二重成果・二重精算を防ぐ
    const resStateBefore = (await getReservationForRun(tx, runId))?.state
    if (resStateBefore !== 'reserved') return { alreadySettled: true, state: resStateBefore }

    const authStillOk = await recheckAuth(tx, bundle)
    const failReason = !modelCheck.ok ? 'response_model_mismatch' : (!validUsage || !validEvaluation ? 'invalid_or_missing_usage_or_result' : (chargedCents > imm.maxRequestCents ? 'request_cost_exceeded' : (!authStillOk ? 'permission_revoked' : (run.status !== 'running' && run.status !== 'pending' ? 'run_not_active' : null))))

    const t = await transitionCostInTx(tx, { runId, targetCostState: 'settled', chargedCents, reason: failReason || 'success' })
    if (t.duplicate) return { alreadySettled: true }

    const usageUnits = usage.total_tokens || ((usage.prompt_tokens || 0) + (usage.completion_tokens || 0))
    await tx.query(
      `update siso.attempts set outcome='response_received', usage_units=$2, cost_cents=$3, result=(coalesce(result,'{}')::jsonb || $4::jsonb)::text where id=$1 returning id`,
      [g.attemptId, usageUnits, chargedCents, JSON.stringify({ commState: 'response_received', costState: 'settled', httpStatus: g.statusCode, providerRequestId: g.requestId, modelCheck: modelCheck.code, chargedCents, requestBodySha256: g.requestBodySha256 })],
    )

    if (failReason) {
      await appendEvent(tx, g.attemptId, 'response_received', 'settled', { policyOrRunFailure: failReason, chargedCents })
      await markRunFailed(tx, runId, failReason)
      return { confirmedArtifact: false, failReason, chargedCents }
    }

    const artifact = await tx.query(
      `insert into siso.artifacts (source_id, output_version, seq, kind, body, run_id) select $1,$2, coalesce(max(seq),0)+1, 'ocr_evaluation', $3::jsonb, $4 from siso.artifacts where source_id=$1 and output_version=$2 returning id`,
      [imm.sourceId, imm.inputVersion, JSON.stringify({
        regions: evaluation,
        transferProvenance: {
          previewId: bundle.preview_id, previewDigest: bundle.preview_digest, attemptId: g.attemptId,
          payloadDigest: imm.payloadDigest, requestBodySha256: g.requestBodySha256,
          rightsRevisionIds: imm.rightsRevisionIds, providerProfileRevisionId: imm.providerProfileRevisionId, profileRevisionNo: imm.profileRevisionNo,
          gatewayId: imm.gatewayId, finalProviderId: imm.finalProviderId, modelId: imm.modelId, policyVersion: POLICY_VERSION,
          providerRequestId: g.requestId, chargedCents, priceRevision: imm.priceRevision,
        },
      }), runId],
    )
    const artifactId = artifact.rows[0].id
    await appendEvent(tx, g.attemptId, 'response_received', 'settled', { artifactId, usageUnits: usage.total_tokens || 0 })
    await tx.query(`update siso.runs set status='succeeded', finalized_at=now(), result=$2 where id=$1`, [runId, JSON.stringify({ artifactId, attemptId: g.attemptId, previewId: bundle.preview_id, previewDigest: bundle.preview_digest })])
    return { confirmedArtifact: true, artifactId, chargedCents, attemptId: g.attemptId }
  })

  diag('worker_completed', { runId, confirmed: completion.confirmedArtifact })
  void hooks
  return { httpSent: true, commState: 'response_received', ...completion, requestId: g.requestId, bodyModelReported: json?.model, bodyModelExpected: pb.modelId }
}

export { appendCostAdjustmentInTx }
