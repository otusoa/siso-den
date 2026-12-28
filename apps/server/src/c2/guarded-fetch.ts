import http from 'node:http'
import net from 'node:net'
import { randomUUID } from 'node:crypto'
import { extractRequestId, redactSecret } from '../evaluation/providers/guarded-http.ts'
import { canonicalDigest, sha256Bytes } from './canon.ts'
import { C2_DEFAULT_DISPATCH_LEASE_MS, C2_DUMMY_BEARER } from './constants.ts'
import { linkAttemptToReservationInTx, getReservationForRun, transitionCostInTx } from './budget-ledger.ts'
import { writeDecision } from './preview-service.ts'
import { isRetryableTxError, lockC2Run, withTx } from './tx.ts'
import type { Pool } from 'pg'

// ---- SSRF / IP分類（PoC guarded-fetch.mjs の検証済みロジックを移植） ----

function ipv6Words(input: string): number[] {
  const s = input.toLowerCase().split('%')[0]
  const v4Match = /(\d+\.\d+\.\d+\.\d+)$/.exec(s)
  let base = s
  let tailWords: number[] = []
  if (v4Match) {
    const oct = v4Match[1].split('.').map(Number)
    tailWords = [(oct[0] << 8) | oct[1], (oct[2] << 8) | oct[3]]
    base = s.slice(0, s.length - v4Match[1].length).replace(/:$/, '')
  }
  if (base.includes('::')) {
    const [l, r] = base.split('::')
    const left = l ? l.split(':').filter(Boolean).map(x => parseInt(x, 16)) : []
    const right = r ? r.split(':').filter(Boolean).map(x => parseInt(x, 16)) : []
    const missing = 8 - left.length - right.length - tailWords.length
    return [...left, ...Array(Math.max(0, missing)).fill(0), ...right, ...tailWords]
  }
  const parts = base ? base.split(':').filter(Boolean).map(x => parseInt(x, 16)) : []
  return [...parts, ...tailWords]
}

export function classifyIp(ip: string): { forbidden: boolean; reason?: string } {
  const family = net.isIP(ip)
  if (family === 4) {
    const [a, b] = ip.split('.').map(Number)
    if (a === 0) return { forbidden: true, reason: 'unspecified_or_reserved_0/8' }
    if (a === 10) return { forbidden: true, reason: 'rfc1918_10/8' }
    if (a === 127) return { forbidden: true, reason: 'loopback_127/8' }
    if (a === 169 && b === 254) return { forbidden: true, reason: 'link_local_metadata_169.254/16' }
    if (a === 172 && b >= 16 && b <= 31) return { forbidden: true, reason: 'rfc1918_172.16/12' }
    if (a === 192 && b === 168) return { forbidden: true, reason: 'rfc1918_192.168/16' }
    if (a === 100 && b >= 64 && b <= 127) return { forbidden: true, reason: 'cgnat_100.64/10' }
    if (a >= 224) return { forbidden: true, reason: 'multicast_or_reserved' }
    if (a === 192 && b === 0) return { forbidden: true, reason: 'special_192.0' }
    return { forbidden: false }
  }
  if (family === 6) {
    const w = ipv6Words(ip)
    if (w.length !== 8 || w.some(n => !Number.isFinite(n))) return { forbidden: true, reason: 'ipv6_parse_failed' }
    const first5Zero = w.slice(0, 5).every(x => x === 0)
    const first6Zero = w.slice(0, 6).every(x => x === 0)
    if ((first5Zero && w[5] === 0xffff) || (first6Zero && (w[6] !== 0 || w[7] > 1))) {
      const v4 = `${w[6] >> 8}.${w[6] & 255}.${w[7] >> 8}.${w[7] & 255}`
      const r = classifyIp(v4)
      return r.forbidden ? { forbidden: true, reason: `ipv4_embedded_${r.reason}` } : { forbidden: false }
    }
    if (first6Zero && w[6] === 0 && w[7] === 0) return { forbidden: true, reason: 'ipv6_unspecified' }
    if (first6Zero && w[6] === 0 && w[7] === 1) return { forbidden: true, reason: 'ipv6_loopback' }
    if ((w[0] & 0xfe00) === 0xfc00) return { forbidden: true, reason: 'ipv6_ula_fc00/7' }
    if ((w[0] & 0xffc0) === 0xfe80) return { forbidden: true, reason: 'ipv6_link_local_fe80/10' }
    if ((w[0] & 0xff00) === 0xff00) return { forbidden: true, reason: 'ipv6_multicast' }
    return { forbidden: false }
  }
  return { forbidden: true, reason: 'not_an_ip_literal' }
}

// policy='local-stub-pin' では許可されたstub IP（127.0.0.1）のみに接続先を固定する。'internet-external' は純粋検査用。
export function validateDnsAnswers(hostname: string, ips: string[], policy: 'internet-external' | 'local-stub-pin' = 'internet-external', allowedStubIps: string[] = []) {
  const h = hostname.toLowerCase()
  if (h === 'localhost' || h.endsWith('.localhost') || h === 'metadata' || h.startsWith('metadata.') || h.endsWith('.metadata.google.internal')) {
    return { ok: false as const, reason: 'forbidden_hostname_metadata_or_localhost' }
  }
  if (h.endsWith('.')) return { ok: false as const, reason: 'trailing_dot_hostname' }
  if (!Array.isArray(ips) || ips.length === 0) return { ok: false as const, reason: 'dns_empty' }
  if (policy === 'local-stub-pin') {
    for (const ip of ips) {
      if (!allowedStubIps.includes(ip)) return { ok: false as const, reason: 'local_stub_ip_not_allowed' }
    }
    return { ok: true as const, pinnedIp: ips[0] }
  }
  for (const ip of ips) {
    const c = classifyIp(ip)
    if (c.forbidden) return { ok: false as const, reason: c.reason ?? 'forbidden_ip', offending: ip }
  }
  return { ok: true as const, pinnedIp: ips[0] }
}

export function validateLogicalUrl(rawUrl: string, expectedOrigin: string, expectedPath: string) {
  let u: URL
  try { u = new URL(rawUrl) } catch { return { ok: false as const, reason: 'url_invalid' } }
  if (u.username || u.password) return { ok: false as const, reason: 'url_userinfo_forbidden' }
  if (u.search || u.hash) return { ok: false as const, reason: 'url_query_or_fragment_forbidden' }
  if (u.hostname.endsWith('.')) return { ok: false as const, reason: 'url_trailing_dot_hostname' }
  if (u.protocol !== 'https:') return { ok: false as const, reason: 'https_required' }
  if (u.origin !== expectedOrigin) return { ok: false as const, reason: 'url_origin_mismatch' }
  if (u.pathname !== expectedPath) return { ok: false as const, reason: 'url_path_mismatch' }
  const port = u.port || '443'
  if (port !== '443') return { ok: false as const, reason: 'url_port_not_allowed' }
  return { ok: true as const, url: u }
}

export function validateHeadersAndBody(input: {
  method: string; headers: Record<string, string>; body: Buffer | string
  expectedRequestBodySha256: string; expectedModel: string; apiKey: string
}) {
  if (input.method !== 'POST') return { ok: false as const, reason: 'http_method_must_be_post' }
  const allowed = new Set(['content-type', 'authorization'])
  const normalized: Record<string, string> = {}
  for (const [k, v] of Object.entries(input.headers || {})) {
    const lk = k.toLowerCase()
    if (!/^[a-z0-9-]+$/.test(lk) || !allowed.has(lk)) return { ok: false as const, reason: 'header_not_in_allowlist' }
    const val = String(v)
    if (/[\r\n]/.test(val) || val.length > 8192) return { ok: false as const, reason: 'header_crlf_or_oversize' }
    normalized[lk] = val
  }
  if (!normalized['content-type']?.startsWith('application/json')) return { ok: false as const, reason: 'content_type_must_be_json' }
  if (normalized.authorization !== `Bearer ${input.apiKey}`) return { ok: false as const, reason: 'authorization_mismatch_or_missing' }

  const bodyBuf = Buffer.isBuffer(input.body) ? Buffer.from(input.body) : Buffer.from(String(input.body), 'utf8')
  const bodySha = sha256Bytes(bodyBuf)
  if (bodySha !== input.expectedRequestBodySha256) return { ok: false as const, reason: 'request_body_sha256_mismatch' }
  let parsed: { model?: unknown }
  try { parsed = JSON.parse(bodyBuf.toString('utf8')) } catch { return { ok: false as const, reason: 'request_body_not_json' } }
  if (parsed.model !== input.expectedModel) return { ok: false as const, reason: 'request_model_id_mismatch' }
  return { ok: true as const, bodyBuf, bodySha }
}

// 検査済みIPのみを返す固定 lookup（Nodeが再び外部DNSへ問い合わせることを防ぐ。all:true でも検査済み1件のみ返す）
export function createPinnedLookup(pinnedIp: string, stats = { calls: 0, returned: [] as string[] }) {
  const fam = net.isIP(pinnedIp)
  return (hostname: string, options: unknown, cb: (...args: unknown[]) => void) => {
    void hostname
    const opts = (typeof options === 'object' && options !== null ? options : { family: Number(options) || 0 }) as { all?: boolean }
    stats.calls += 1
    stats.returned.push(pinnedIp)
    if (opts.all) return cb(null, [{ address: pinnedIp, family: fam }])
    return cb(null, pinnedIp, fam)
  }
}

async function appendAttemptEvent(tx: Parameters<Parameters<typeof withTx>[1]>[0], input: { attemptId: string; commState: string; costState: string; meta?: Record<string, unknown> }) {
  // 呼び出し元がロックしたAttempt行に対して連番を採る。
  await tx.query(
    `insert into siso.attempt_transfer_events (attempt_id, event_seq, comm_state, cost_state, meta)
     select $1, coalesce(max(event_seq),0)+1, $2, $3, $4::jsonb from siso.attempt_transfer_events where attempt_id=$1`,
    [input.attemptId, input.commState, input.costState, JSON.stringify(input.meta || {})],
  )
}

async function markRunFailedPreserveLineage(tx: Parameters<Parameters<typeof withTx>[1]>[0], runId: string, code: string, extra: Record<string, unknown> = {}) {
  await tx.query(
    `update siso.runs set status='failed', finalized_at=now(), result=(coalesce(result,'{}')::jsonb || $2::jsonb)::text
     where id=$1 and status in ('pending','running')`,
    [runId, JSON.stringify({ failureCode: code, ...extra })],
  )
}

// 拒否Attemptの新規記録。既存Attemptが1件でも存在する場合は他Workerの進行中試行を上書きせず、予約解放も行わない。
// Run行を先にロックし、拒否記録と予約解放を同じトランザクションで確定する。
async function recordDeniedAttempt(pool: Pool, input: { runId: string; previewId: string; reasonCodes: string[]; bodySha: string }) {
  return withTx(pool, async (tx) => {
    const run = await lockC2Run(tx, input.runId)
    const prior = (await tx.query(`select id, outcome from siso.attempts where run_id=$1 order by seq desc limit 1 for update`, [input.runId])).rows[0] as { id: string; outcome: string } | undefined
    if (prior) return { attemptId: prior.id, priorOutcome: prior.outcome, created: false }
    if (!run || !['pending', 'running'].includes(run.status)) return { created: false }
    const r = await getReservationForRun(tx, input.runId)
    const ins = await tx.query(
      `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result) values ($1,1,$2,'denied',0,$3::text) returning id`,
      [input.runId, 'c2-local-stub', JSON.stringify({ commState: 'denied', costState: 'released', reasonCodes: input.reasonCodes, requestBodySha256: input.bodySha, previewId: input.previewId })],
    )
    if (r && r.state === 'reserved') await transitionCostInTx(tx, { runId: input.runId, targetCostState: 'released', reason: input.reasonCodes[0] || 'denied' })
    await appendAttemptEvent(tx, { attemptId: ins.rows[0].id as string, commState: 'denied', costState: 'released', meta: { reasonCodes: input.reasonCodes } })
    await markRunFailedPreserveLineage(tx, input.runId, (input.reasonCodes[0] || 'denied').toLowerCase().slice(0, 64))
    return { attemptId: ins.rows[0].id as string, priorOutcome: 'denied', created: true }
  })
}

export type ExpectedRequest = {
  endpointOrigin: string
  endpointPath: string
  requestBodySha256: string
  modelId: string
  providerProfileRevisionId: string
  gatewayId: string | null
  finalProviderId: string
  rightsRevisionIds: string[]
  policyVersion: string
  previewId: string
  previewDigest: string
  payloadDigest: string
  estimatedCostCents: number
}

export type GuardedFetchOptions = {
  pool: Pool
  runId: string
  previewId: string
  method: string
  url: string
  headers: Record<string, string>
  body: string | Buffer
  expected: ExpectedRequest
  apiKey: string
  localStub: { host: string; port: number } | undefined
  timeoutMs?: number
  settlementLeaseMs?: number
  signal?: AbortSignal
  resolver?: (hostname: string) => Promise<string[]>
  policyEval: (ctx: { url: URL; bodySha: string }) => Promise<{ allowed: boolean; outcomeKind?: string; reasons?: string[]; policyVersion?: string }>
  preAuthCheck?: (tx: Parameters<Parameters<typeof withTx>[1]>[0]) => Promise<boolean>
}

export type GuardedFetchResult = {
  ok: boolean
  httpSent: boolean
  stage?: string
  code?: string
  commState?: string
  costState?: string
  statusCode?: number
  bodyText?: string
  headers?: http.IncomingHttpHeaders
  requestId?: string | null
  requestBodySha256?: string
  attemptId?: string
  leaseToken?: string
  policyRejection?: string
  transportStatus?: string
  reasonCodes?: string[]
  inFlight?: boolean
  // 他Workerが作成・所有するAttemptや既存の結果に触れた非干渉の拒否を示す。予約解放・Run失敗化をしてはいけない。
  nonInterfering?: boolean
}

// C2 Guarded Fetch（PEP）。
// 物理接続先をローカルstub（127.0.0.1）かつダミーBearerに限定し、送信前記録のDB commit成功後にのみsocketを開く。
// 外部HTTP中はDBトランザクションを保持しない。リダイレクトは追従しない。
export async function guardedFetchSend(opts: GuardedFetchOptions): Promise<GuardedFetchResult> {
  const { pool, runId, previewId, method, url, headers, body, expected } = opts
  const preparedBody = Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(String(body), 'utf8')
  const computedBodySha = sha256Bytes(preparedBody)

  const denyBeforeRecord = async (reason: string, extra: string[] = []): Promise<GuardedFetchResult> => {
    const reasons = [...new Set([reason, ...extra])]
    const rec = await recordDeniedAttempt(pool, { runId, previewId, reasonCodes: reasons, bodySha: computedBodySha })
    if (!rec.created) {
      const inFlight = ['send_pending', 'dispatch_started', 'response_received'].includes(rec.priorOutcome ?? '')
      return { ok: false, httpSent: false, stage: 'pre-record', code: reason, nonInterfering: true, inFlight, attemptId: rec.attemptId, reasonCodes: reasons }
    }
    return { ok: false, httpSent: false, stage: 'pre-record', code: reason, commState: 'denied', attemptId: rec.attemptId, reasonCodes: reasons }
  }

  // 最重要の製品境界: ローカルstub宛（127.0.0.1）・固定ダミーBearer以外は一切送信しない
  if (!opts.localStub || opts.localStub.host !== '127.0.0.1' || !Number.isInteger(opts.localStub.port) || opts.localStub.port < 1 || opts.localStub.port > 65535) {
    return denyBeforeRecord('local_stub_only_transport_required')
  }
  if (opts.apiKey !== C2_DUMMY_BEARER) return denyBeforeRecord('non_dummy_credential_forbidden')

  const uCheck = validateLogicalUrl(url, expected.endpointOrigin, expected.endpointPath)
  if (!uCheck.ok) return denyBeforeRecord(uCheck.reason)
  const partCheck = validateHeadersAndBody({
    method, headers, body: preparedBody, expectedRequestBodySha256: expected.requestBodySha256, expectedModel: expected.modelId, apiKey: opts.apiKey,
  })
  if (!partCheck.ok) return denyBeforeRecord(partCheck.reason)

  // Profile版のDB実体・content digest・Gateway/final/model 照合
  const profRow = (await pool.query(`select * from siso.provider_profile_revisions where id=$1`, [expected.providerProfileRevisionId])).rows[0] as
    { id: string; body: Record<string, unknown>; content_sha256: string } | undefined
  if (!profRow || profRow.content_sha256 !== canonicalDigest(profRow.body)) return denyBeforeRecord('profile_revision_missing_or_tampered')
  const pb = profRow.body as { modelId?: string; gateway?: { id?: string } | null; finalProvider?: { id?: string } }
  if (pb.modelId !== expected.modelId || (pb.gateway?.id || null) !== expected.gatewayId || pb.finalProvider?.id !== expected.finalProviderId) {
    return denyBeforeRecord('gateway_or_final_provider_mismatch')
  }

  // PDP最終判定（例外もFail-Closed）
  let pdpRes: Awaited<ReturnType<GuardedFetchOptions['policyEval']>>
  try { pdpRes = await opts.policyEval({ url: uCheck.url, bodySha: partCheck.bodySha }) }
  catch (error) {
    if (isRetryableTxError(error)) throw error
    return denyBeforeRecord('policy_evaluation_exception')
  }
  if (!pdpRes || !pdpRes.allowed) return denyBeforeRecord(pdpRes?.outcomeKind || 'pdp_deny', pdpRes?.reasons || ['PDP_DENIED'])
  if (pdpRes.policyVersion !== expected.policyVersion) return denyBeforeRecord('policy_version_mismatch')

  // DNS / SSRF 検査：local-stub-pin では許可IP 127.0.0.1 のみを返し、物理socketも 127.0.0.1 へピン留めする。
  // 論理ホスト名に対して外部DNS問い合わせを行わない既定resolver（注入resolverがある試験時のみそれを検査）。
  const ips = opts.resolver ? await opts.resolver(uCheck.url.hostname).catch(() => null) : ['127.0.0.1']
  if (!ips) return denyBeforeRecord('dns_resolution_error_fail_closed')
  const dnsCheck = validateDnsAnswers(uCheck.url.hostname, ips, 'local-stub-pin', ['127.0.0.1'])
  if (!dnsCheck.ok) return denyBeforeRecord(dnsCheck.reason)
  const pinnedIp = dnsCheck.pinnedIp // 常に '127.0.0.1'

  const existing = (await pool.query(`select id, outcome from siso.attempts where run_id=$1 order by seq desc limit 1`, [runId])).rows[0] as { id: string; outcome: string } | undefined
  if (existing) {
    const active = ['send_pending', 'dispatch_started', 'response_received'].includes(existing.outcome)
    return { ok: false, httpSent: false, stage: 'dedup', code: 'RUN_ALREADY_HAS_NON_PENDING_ATTEMPT', nonInterfering: true, inFlight: active, attemptId: existing.id }
  }

  // (3) 送信前Attempt記録をDB commit。INSERTに成功したこの呼び出しだけが当該Attemptの送信オーナーになる。
  let preRecord: { attemptId: string; created: boolean; outcome: string } | undefined
  try {
    preRecord = await withTx(pool, async (tx) => {
      const run = await lockC2Run(tx, runId)
      const again = (await tx.query(`select id, outcome from siso.attempts where run_id=$1 for update`, [runId])).rows[0] as { id: string; outcome: string } | undefined
      if (again) return { attemptId: again.id, created: false, outcome: again.outcome }
      if (!run || !['pending', 'running'].includes(run.status)) return undefined
      const ins = await tx.query(
        `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result)
         values ($1,1,$2,'send_pending',$3,$4::text) returning id`,
        [runId, expected.modelId, expected.estimatedCostCents, JSON.stringify({
          stage: 'pre_dispatch_record', commState: 'send_pending', modelId: expected.modelId,
          previewId: expected.previewId, previewDigest: expected.previewDigest,
          requestBodySha256: partCheck.bodySha, payloadDigest: expected.payloadDigest,
          providerProfileRevisionId: profRow.id, rightsRevisionIds: expected.rightsRevisionIds,
          gatewayId: expected.gatewayId, finalProviderId: expected.finalProviderId, policyVersion: pdpRes.policyVersion ?? expected.policyVersion,
        })],
      )
      const id = ins.rows[0].id as string
      const linked = await linkAttemptToReservationInTx(tx, { runId, attemptId: id })
      if (!linked.ok) throw new Error('reservation_link_failed_rollback')
      return { attemptId: id, created: true, outcome: 'send_pending' }
    })
  } catch (error) {
    if (isRetryableTxError(error)) throw error
    // INSERTのTxがROLLBACKされている場合でも、他Workerが予約へ別Attemptを紐付け済みなら解放しない
    await withTx(pool, async (tx) => {
      await lockC2Run(tx, runId)
      const attempt = await tx.query('select id from siso.attempts where run_id=$1 for update', [runId])
      if (attempt.rowCount) return
      const r = await getReservationForRun(tx, runId)
      if (r?.state === 'reserved' && !r.attempt_id) {
        await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'pre_dispatch_record_commit_failed' })
      }
      await markRunFailedPreserveLineage(tx, runId, 'pre_dispatch_record_commit_failed')
    })
    return { ok: false, httpSent: false, stage: 'pre-record-commit', code: 'PRE_DISPATCH_RECORD_COMMIT_FAILED' }
  }
  if (!preRecord) return { ok: false, httpSent: false, code: 'RUN_NOT_ACTIVE', nonInterfering: true }
  if (!preRecord.created) {
    const active = ['send_pending', 'dispatch_started', 'response_received'].includes(preRecord.outcome)
    return { ok: false, httpSent: false, stage: 'dedup', code: 'ATTEMPT_ALREADY_CREATED_BY_CONCURRENT_WORKER', nonInterfering: true, inFlight: active, attemptId: preRecord.attemptId }
  }
  const targetAttemptId: string = preRecord.attemptId

  // (4) dispatch_started へ遷移してcommit（leaseToken発行。Run取消・Preview期限・AUTHを再確認）
  const leaseToken = randomUUID()
  let preDispatch: { go: boolean; code?: string }
  try {
    preDispatch = await withTx(pool, async (tx) => {
      const run = await lockC2Run(tx, runId)
      const expOk = (await tx.query(`select (expires_at > now()) as ok from siso.evaluation_previews where id=$1`, [previewId])).rows[0] as { ok: boolean } | undefined
      const allowedByHook = opts.preAuthCheck ? await opts.preAuthCheck(tx) : true
      if (!run || !['pending', 'running'].includes(run.status) || !expOk?.ok || !allowedByHook) {
        const denied = await tx.query(`update siso.attempts set outcome='denied' where id=$1 and outcome='send_pending'`, [targetAttemptId])
        if (denied.rowCount !== 1) return { go: false, code: 'PRE_DISPATCH_RECHECK_DENIED' }
        const r = await getReservationForRun(tx, runId)
        if (r && r.state === 'reserved') await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'pre_dispatch_recheck_denied' })
        await appendAttemptEvent(tx, { attemptId: targetAttemptId, commState: 'denied', costState: 'released', meta: { reason: !expOk?.ok ? 'expired' : 'auth_or_state_recheck' } })
        await markRunFailedPreserveLineage(tx, runId, 'pre_dispatch_recheck_denied')
        return { go: false, code: 'PRE_DISPATCH_RECHECK_DENIED' }
      }
      const cas = await tx.query(
        `update siso.attempts set outcome='dispatch_started', result=(coalesce(result,'{}')::jsonb || $2::jsonb)::text
         where id=$1 and outcome='send_pending'`,
        [targetAttemptId, JSON.stringify({ leaseToken, dispatchStartedAt: new Date().toISOString(), commState: 'dispatch_started' })],
      )
      if ((cas.rowCount ?? 0) !== 1) throw new Error('dispatch_started_cas_failed')
      await appendAttemptEvent(tx, { attemptId: targetAttemptId, commState: 'dispatch_started', costState: 'reserved', meta: { requestBodySha256: partCheck.bodySha } })
      return { go: true }
    })
  } catch (error) {
    if (isRetryableTxError(error)) throw error
    // CAS競合やcommit失敗時に共有予約を解放すると、進行中の他Workerの送信を0円扱いにしてしまうため非干渉とする
    return { ok: false, httpSent: false, stage: 'dispatch-cas', code: 'CONCURRENT_DISPATCH_TRANSITION_OR_COMMIT_FAILED', nonInterfering: true, inFlight: true, attemptId: targetAttemptId }
  }
  if (!preDispatch.go) return { ok: false, httpSent: false, stage: 'dispatch-check', code: preDispatch.code }

  if (opts.signal?.aborted) {
    await withTx(pool, async (tx) => {
      await lockC2Run(tx, runId)
      const cas = await tx.query(`update siso.attempts set outcome='failed_before_dispatch' where id=$1 and outcome='dispatch_started' and result::jsonb->>'leaseToken'=$2`, [targetAttemptId, leaseToken])
      if (cas.rowCount !== 1) return
      const res = await getReservationForRun(tx, runId)
      const costState = res?.state === 'reserved' ? 'released' : res?.state ?? 'released'
      if (res?.state === 'reserved') await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'aborted_before_socket' })
      await appendAttemptEvent(tx, { attemptId: targetAttemptId, commState: 'failed_before_dispatch', costState, meta: { reason: 'aborted_before_socket' } })
      await markRunFailedPreserveLineage(tx, runId, 'failed_before_dispatch')
    })
    return { ok: false, httpSent: false, stage: 'pre-socket-abort', code: 'ABORTED_BEFORE_SEND', attemptId: targetAttemptId }
  }

  // (5) 実HTTP送信：socket接続先は 127.0.0.1:localStub.port 固定（hostnameには論理名を渡し lookup フックで pinnedIp を返す）
  const physicalPort = opts.localStub.port
  const timeoutMs = Math.min(Math.max(1, opts.timeoutMs ?? 15_000), 300_000)
  const httpResult = await new Promise<{ kind: 'response'; statusCode?: number; headers: http.IncomingHttpHeaders; text: string } | { kind: 'timeout' | 'aborted_after_start' | 'network'; error?: string }>((resolve) => {
    let settled = false
    let timedOut = false
    let aborted = false
    const finish = (v: { kind: 'response'; statusCode?: number; headers: http.IncomingHttpHeaders; text: string } | { kind: 'timeout' | 'aborted_after_start' | 'network'; error?: string }) => {
      if (!settled) { settled = true; clearTimeout(timer); opts.signal?.removeEventListener('abort', onAbort); resolve(v) }
    }
    const req = http.request({
      hostname: pinnedIp, // 物理接続先は検査済み 127.0.0.1 リテラル固定（論理ホスト名への外部接続経路を持たない）
      port: physicalPort,
      path: uCheck.url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opts.apiKey}`,
        'Content-Length': String(partCheck.bodyBuf.length),
      },
      agent: false,
      lookup: createPinnedLookup(pinnedIp) as unknown as net.LookupFunction, // 二重の安全策として lookup もピン留め
    }, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (c: Buffer) => { size += c.length; if (size <= 16 * 1024 * 1024) chunks.push(c) })
      res.on('end', () => finish({ kind: 'response', statusCode: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', (e: Error) => finish({ kind: 'network', error: e.message }))
    })
    const timer = setTimeout(() => { timedOut = true; req.destroy(new Error('c2_timeout')) }, timeoutMs)
    const onAbort = () => { aborted = true; req.destroy(new Error('c2_abort')) }
    opts.signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', (e) => {
      if (timedOut) return finish({ kind: 'timeout' })
      if (aborted || opts.signal?.aborted) return finish({ kind: 'aborted_after_start' })
      finish({ kind: 'network', error: redactSecret(e.message || '', opts.apiKey).slice(0, 200) })
    })
    req.write(partCheck.bodyBuf)
    req.end()
  })

  const finishUnknown = async (kind: string) => withTx(pool, async (tx) => {
    await lockC2Run(tx, runId)
    const cas = await tx.query(`update siso.attempts set outcome='unknown' where id=$1 and outcome='dispatch_started' and result::jsonb->>'leaseToken'=$2`, [targetAttemptId, leaseToken])
    if (cas.rowCount !== 1) return undefined
    const r = await getReservationForRun(tx, runId)
    let costState = 'uncertain'
    if (r && r.state === 'reserved') {
      await transitionCostInTx(tx, { runId, targetCostState: 'uncertain', reason: kind })
    } else if (r) costState = r.state
    await appendAttemptEvent(tx, { attemptId: targetAttemptId, commState: 'unknown', costState, meta: { transportError: kind, requestBodySha256: partCheck.bodySha } })
    await markRunFailedPreserveLineage(tx, runId, 'transfer_unknown', { transferState: 'unknown', attemptId: targetAttemptId })
    return costState
  })

  if (httpResult.kind !== 'response') {
    const costState = await finishUnknown(httpResult.kind)
    return { ok: false, httpSent: true, transportStatus: httpResult.kind, commState: 'unknown', costState, attemptId: targetAttemptId, requestBodySha256: partCheck.bodySha, code: `HTTP_${httpResult.kind.toUpperCase()}` }
  }

  const statusCode = httpResult.statusCode ?? 0
  const parsedJson = (() => { try { return JSON.parse(httpResult.text) } catch { return null } })()
  const headerPairs: [string, string][] = Object.entries(httpResult.headers || {}).flatMap(([k, v]) =>
    v === undefined ? [] : [[k, Array.isArray(v) ? v.join(', ') : String(v)]],
  )
  const requestId = extractRequestId(new Headers(headerPairs), parsedJson)

  // 応答受信を leaseToken 条件付きで記録してcommitしてから呼び出し元へ返す（この時点では費用は reserved のまま）
  const recorded = await withTx(pool, async (tx) => {
    await lockC2Run(tx, runId)
    const cas = await tx.query(
      `update siso.attempts set outcome='response_received',
         result=(result::jsonb || $3::jsonb || jsonb_build_object(
           'completedAt', statement_timestamp(),
           'settlementExpiresAt', statement_timestamp() + $4::double precision * interval '1 millisecond'
         ))::text
       where id=$1 and outcome='dispatch_started' and result::jsonb->>'leaseToken'=$2`,
      [targetAttemptId, leaseToken, JSON.stringify({ httpStatus: statusCode, providerRequestId: requestId }), opts.settlementLeaseMs ?? C2_DEFAULT_DISPATCH_LEASE_MS],
    )
    if (cas.rowCount !== 1) return false
    const r = await getReservationForRun(tx, runId)
    await appendAttemptEvent(tx, { attemptId: targetAttemptId, commState: 'response_received', costState: r?.state || 'reserved', meta: { httpStatus: statusCode, providerRequestId: requestId } })
    if (statusCode >= 300 && statusCode < 400 && r?.state === 'reserved') {
      const cost = await transitionCostInTx(tx, { runId, targetCostState: 'uncertain', reason: 'redirect_response_conservative' })
      if (cost.ok && !cost.duplicate) {
        await appendAttemptEvent(tx, { attemptId: targetAttemptId, commState: 'response_received', costState: cost.state, meta: { policyRejection: 'redirect_rejected', httpStatus: statusCode } })
        await markRunFailedPreserveLineage(tx, runId, 'redirect_rejected')
      }
    }
    return true
  })
  if (!recorded) {
    return { ok: false, httpSent: true, commState: 'unknown', code: 'ATTEMPT_LEASE_LOST_AFTER_HTTP', attemptId: targetAttemptId, requestBodySha256: partCheck.bodySha }
  }

  // リダイレクトは追従せず拒否。課金有無不明のため予約は保守的に uncertain へ移す。
  if (statusCode >= 300 && statusCode < 400) {
    return { ok: false, httpSent: true, commState: 'response_received', policyRejection: 'redirect_rejected', statusCode, attemptId: targetAttemptId, requestId }
  }

  return { ok: true, httpSent: true, commState: 'response_received', statusCode, bodyText: httpResult.text, headers: httpResult.headers, requestId, requestBodySha256: partCheck.bodySha, attemptId: targetAttemptId, leaseToken }
}

export { writeDecision }
