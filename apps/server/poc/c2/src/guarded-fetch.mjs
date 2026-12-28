import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { extractRequestId, redactSecret } from '../../../src/evaluation/providers/guarded-http.ts'
import { canonicalDigest } from './canon.mjs'
import { linkAttemptToReservationInTx, transitionCostInTx, getReservationForRun } from './budget-safe.mjs'

const sha256Buf = (b) => createHash('sha256').update(b).digest('hex')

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

// IPv6を8つの16bitワードへ正規化（IPv4埋め込み表記にも対応）
function ipv6Words(input) {
  const s = input.toLowerCase().split('%')[0]
  const v4Match = /(\d+\.\d+\.\d+\.\d+)$/.exec(s)
  let base = s
  let tailWords = []
  if (v4Match) {
    const oct = v4Match[1].split('.').map(Number)
    tailWords = [(oct[0] << 8) | oct[1], (oct[2] << 8) | oct[3]]
    base = s.slice(0, s.length - v4Match[1].length).replace(/:$/, '')
  }
  if (base.includes('::')) {
    const [l, r] = base.split('::')
    const left = l ? l.split(':').filter(Boolean).map((x) => parseInt(x, 16)) : []
    const right = r ? r.split(':').filter(Boolean).map((x) => parseInt(x, 16)) : []
    const missing = 8 - left.length - right.length - tailWords.length
    return [...left, ...Array(Math.max(0, missing)).fill(0), ...right, ...tailWords]
  }
  const parts = base ? base.split(':').filter(Boolean).map((x) => parseInt(x, 16)) : []
  return [...parts, ...tailWords]
}

export function classifyIp(ip) {
  // 戻り値: { kind: 'ipv4'|'ipv6', forbidden: boolean, reason? }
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
    if (w.length !== 8 || w.some((n) => !Number.isFinite(n))) return { forbidden: true, reason: 'ipv6_parse_failed' }
    const first5Zero = w.slice(0, 5).every((x) => x === 0)
    const first6Zero = w.slice(0, 6).every((x) => x === 0)
    // IPv4-mapped (::ffff:a.b.c.d) または IPv4-compatible (::a.b.c.d) をIPv4として再判定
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

// DNS解答群の評価（1件でも禁止IPがあれば拒否。metadata/localhost名も名前段階で拒否）
export function validateDnsAnswers(hostname, ips, policy = 'internet-external', allowedStubIps = []) {
  const h = hostname.toLowerCase()
  if (h === 'localhost' || h.endsWith('.localhost') || h === 'metadata' || h.startsWith('metadata.') || h.endsWith('.metadata.google.internal') || h === 'metadata.google.internal') {
    return { ok: false, reason: 'forbidden_hostname_metadata_or_localhost' }
  }
  if (h.endsWith('.')) return { ok: false, reason: 'trailing_dot_hostname' }
  if (!Array.isArray(ips) || ips.length === 0) return { ok: false, reason: 'dns_empty' }
  if (policy === 'poc-stub-pin') {
    for (const ip of ips) {
      if (!allowedStubIps.includes(ip)) return { ok: false, reason: 'poc_pin_ip_not_in_allowed_stub_ips', offending: ip }
    }
    return { ok: true, pinnedIp: ips[0] }
  }
  for (const ip of ips) {
    const c = classifyIp(ip)
    if (c.forbidden) return { ok: false, reason: c.reason, offending: ip }
  }
  return { ok: true, pinnedIp: ips[0] }
}

export function validateLogicalUrl(rawUrl, expectedOrigin, expectedPath, opts = {}) {
  let u
  try { u = new URL(rawUrl) } catch { return { ok: false, reason: 'url_invalid' } }
  if (u.username || u.password) return { ok: false, reason: 'url_userinfo_forbidden' }
  if (u.search || u.hash) return { ok: false, reason: 'url_query_or_fragment_forbidden' }
  if (u.hostname.endsWith('.')) return { ok: false, reason: 'url_trailing_dot_hostname' }
  if (u.protocol !== 'https:') {
    const loopbackHttp = opts.pocAllowHttpLoopback === true && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === '[::1]')
    if (!loopbackHttp) return { ok: false, reason: 'https_required' }
  }
  if (u.origin !== expectedOrigin) return { ok: false, reason: 'url_origin_mismatch' }
  if (u.pathname !== expectedPath) return { ok: false, reason: 'url_path_mismatch' }
  const port = u.port || (u.protocol === 'https:' ? '443' : '80')
  const allowedPorts = opts.allowedPorts || ['443']
  if (!allowedPorts.includes(port)) return { ok: false, reason: 'url_port_not_allowed' }
  return { ok: true, url: u }
}

export function validateHeadersAndBody({ method, headers, body, expectedRequestBodySha256, expectedModel, apiKey, allowedExtraHeaders = [] }) {
  if (method !== 'POST') return { ok: false, reason: 'http_method_must_be_post' }
  const allowed = new Set(['content-type', 'authorization', ...allowedExtraHeaders.map((x) => x.toLowerCase())])
  const normalized = {}
  for (const [k, v] of Object.entries(headers || {})) {
    const lk = k.toLowerCase()
    if (!/^[a-z0-9-]+$/.test(lk) || !allowed.has(lk)) return { ok: false, reason: 'header_not_in_allowlist', header: lk }
    if (lk === 'host' || lk === 'content-length') return { ok: false, reason: 'header_host_or_length_forbidden' }
    const val = String(v)
    if (/[\r\n]/.test(val) || val.length > 8192) return { ok: false, reason: 'header_crlf_or_oversize', header: lk }
    normalized[lk] = val
  }
  if (!normalized['content-type']?.startsWith('application/json')) return { ok: false, reason: 'content_type_must_be_json' }
  if (!normalized.authorization || normalized.authorization !== `Bearer ${apiKey}`) return { ok: false, reason: 'authorization_mismatch_or_missing' }

  // 検査と送信で同一バイト列を使うため、ここで必ずコピーしたBufferを確定させる
  const bodyBuf = Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(String(body), 'utf8')
  const bodySha = sha256Buf(bodyBuf)
  if (expectedRequestBodySha256 && bodySha !== expectedRequestBodySha256) return { ok: false, reason: 'request_body_sha256_mismatch' }
  let parsed
  try { parsed = JSON.parse(bodyBuf.toString('utf8')) } catch { return { ok: false, reason: 'request_body_not_json' } }
  if (parsed.model !== expectedModel) return { ok: false, reason: 'request_model_id_mismatch' }
  return { ok: true, bodyBuf, bodySha, parsed, headers: normalized }
}

// Node http/https の lookup オプションに注入する固定IP関数（検査済みIPへ接続をピン留め。DNS再問い合わせをしない）
export function createPinnedLookup(pinnedIp, stats = { calls: 0, returned: [] }) {
  const fam = net.isIP(pinnedIp)
  return (hostname, options, cb) => {
    const opts = typeof options === 'object' ? options : { family: Number(options) || 0 }
    stats.calls += 1
    if (opts.all) { stats.returned.push(pinnedIp); return cb(null, [{ address: pinnedIp, family: fam }]) }
    stats.returned.push(pinnedIp)
    return cb(null, pinnedIp, fam)
  }
}

async function insertAttemptEvent(tx, { attemptId, commState, costState, meta }) {
  await tx.query(
    `insert into c2_poc.attempt_events (attempt_id, event_seq, comm_state, cost_state, meta)
     select $1, coalesce(max(event_seq),0)+1, $2, $3, $4::jsonb from c2_poc.attempt_events where attempt_id=$1`,
    [attemptId, commState, costState, JSON.stringify(meta || {})],
  )
}

async function recordDeniedAttempt(pool, { runId, previewId, reasonCodes, bodySha, costState = 'released' }) {
  return withTx(pool, async (tx) => {
    // 既にAttemptがある場合は状態を壊さない（事前拒否と到達後の扱いを区別）
    const prior = (await tx.query(`select id, outcome from siso.attempts where run_id=$1 order by seq desc limit 1`, [runId])).rows[0]
    if (prior && !['send_pending', 'denied'].includes(prior.outcome)) return { attemptId: prior.id, reused: true }
    if (prior && prior.outcome === 'send_pending') {
      await tx.query(`update siso.attempts set outcome='denied' where id=$1`, [prior.id])
      const r = await getReservationForRun(tx, runId)
      if (r && r.state === 'reserved') await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: reasonCodes[0] || 'denied' })
      await insertAttemptEvent(tx, { attemptId: prior.id, commState: 'denied', costState: 'released', meta: { reasonCodes } })
      return { attemptId: prior.id }
    }
    const attemptId = prior?.id || (await tx.query(
      `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result) select $1, coalesce(max(seq),0)+1, 'c2-poc', 'denied', 0, $2::text from siso.attempts where run_id=$1 returning id`,
      [runId, JSON.stringify({ commState: 'denied', costState, reasonCodes, requestBodySha256: bodySha, previewId })],
    )).rows[0].id
    if (!prior) {
      const res = await getReservationForRun(tx, runId)
      if (res && res.state === 'reserved') await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: reasonCodes[0] || 'denied' })
      await insertAttemptEvent(tx, { attemptId, commState: 'denied', costState: 'released', meta: { reasonCodes } })
    }
    return { attemptId }
  })
}

// C2 Guarded Fetch（PEP）本体。
// 順序: (1)実HTTP body確定・hash (2)URL/method/header/model/Profile/PDP最終判定＋SSRF/DNS (3)Attempt事前記録commit (4)dispatch_started commit (5)pinningしてsocket送信
export async function guardedFetchSend(opts) {
  const {
    pool, runId, previewId, method, url, headers, body, expected,
    apiKey, timeoutMs = 8000, signal, resolver, transport,
    policyEval, preAuthCheck, debugCrashAfter,
  } = opts
  void previewId
  const preparedBody = Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(String(body), 'utf8')
  const computedBodySha = sha256Buf(preparedBody)

  const denyBeforeRecord = async (reason, extra = []) => {
    const reasons = [...new Set([reason, ...extra])]
    if (runId) await recordDeniedAttempt(pool, { runId, previewId, reasonCodes: reasons, bodySha: computedBodySha }).catch(() => {})
    else await pool.query(`insert into c2_poc.decisions (preview_id, stage, allowed, reason_codes, policy_version) values ($1,'guard',false,$2::jsonb,$3)`, [previewId, JSON.stringify(reasons), expected.policyVersion || 'c2-poc-pdp-v1']).catch(() => {})
    return { ok: false, httpSent: false, stage: 'pre-record', code: reason, reasonCodes: reasons }
  }

  // (1)(2) リクエスト構造・バイト列の検証
  const uCheck = validateLogicalUrl(url, expected.endpointOrigin, expected.endpointPath, { pocAllowHttpLoopback: opts.pocAllowHttpLoopback, allowedPorts: opts.allowedPorts })
  if (!uCheck.ok) return denyBeforeRecord(uCheck.reason)
  const partCheck = validateHeadersAndBody({
    method, headers, body: preparedBody,
    expectedRequestBodySha256: expected.requestBodySha256, expectedModel: expected.modelId,
    apiKey, allowedExtraHeaders: expected.allowedExtraHeaders || [],
  })
  if (!partCheck.ok) return denyBeforeRecord(partCheck.reason)

  // Profile版・Gateway/final・content digestの実DB照合
  const profRow = (await pool.query(`select * from c2_poc.provider_profiles where id=$1`, [expected.providerProfileRevisionId])).rows[0]
  if (!profRow || profRow.content_sha256 !== canonicalDigest(profRow.body)) return denyBeforeRecord('profile_revision_missing_or_tampered')
  const pb = profRow.body
  if (pb.modelId !== expected.modelId || (pb.gateway?.id || null) !== expected.gatewayId || pb.finalProvider.id !== expected.finalProviderId) {
    return denyBeforeRecord('gateway_or_final_provider_mismatch')
  }

  // PDP最終判定（例外・unknownもFail-Closed）
  let pdpRes
  try { pdpRes = await policyEval({ url: uCheck.url, bodyBuf: partCheck.bodyBuf, headers: partCheck.headers }) }
  catch { return denyBeforeRecord('policy_evaluation_exception') }
  if (!pdpRes || !pdpRes.allowed) return denyBeforeRecord(pdpRes?.outcomeKind || 'pdp_deny', pdpRes?.reasons || ['PDP_DENIED'])
  if (expected.policyVersion && pdpRes.policyVersion !== expected.policyVersion) return denyBeforeRecord('policy_version_mismatch')

  // SSRF / DNS（注入resolverのみ使用。外部DNS問い合わせをしない）
  if (typeof resolver !== 'function') return denyBeforeRecord('resolver_not_configured_fail_closed')
  const logicalHostname = uCheck.url.hostname
  let ips
  try { ips = await resolver(logicalHostname) } catch { return denyBeforeRecord('dns_resolution_error_fail_closed') }
  const dnsCheck = validateDnsAnswers(logicalHostname, ips, transport?.dnsPolicy || 'internet-external', transport?.allowedStubIps || (transport?.stubIp ? [transport.stubIp] : []))
  if (!dnsCheck.ok) return denyBeforeRecord(dnsCheck.reason)
  const pinnedIp = dnsCheck.pinnedIp

  // 送信前に既存Attemptがないか確認（同一Runの二重送信防止）
  const existing = (await pool.query(`select id, outcome from siso.attempts where run_id=$1 order by seq desc limit 1`, [runId])).rows[0]
  if (existing && existing.outcome !== 'send_pending') {
    return { ok: false, httpSent: false, stage: 'dedup', code: 'RUN_ALREADY_HAS_NON_PENDING_ATTEMPT', existingOutcome: existing.outcome }
  }

  // (3) Attempt dispatch前記録をDB commit（commit失敗時は外部HTTPを開始せず予約を解放）
  let attemptId = existing?.id
  if (!attemptId) {
    try {
      attemptId = await withTx(pool, async (tx) => {
        await tx.query('select pg_advisory_xact_lock(73960, hashtext($1))', [runId])
        const again = (await tx.query(`select id from siso.attempts where run_id=$1 for update`, [runId])).rows[0]
        if (again) return again.id
        const ins = await tx.query(
          `insert into siso.attempts (run_id, seq, provider, outcome, cost_cents, result)
           values ($1,1,$2,'send_pending',$3,$4::text) returning id`,
          [runId, expected.modelId, expected.estimatedCostCents, JSON.stringify({
            stage: 'pre_dispatch_record', previewId: expected.previewId, previewDigest: expected.previewDigest,
            requestBodySha256: partCheck.bodySha, payloadDigest: expected.payloadDigest,
            providerProfileRevisionId: profRow.id, rightsRevisionIds: expected.rightsRevisionIds,
            gatewayId: expected.gatewayId, finalProviderId: expected.finalProviderId, policyVersion: pdpRes.policyVersion,
          })],
        )
        const id = ins.rows[0].id
        await linkAttemptToReservationInTx(tx, { runId, attemptId: id })
        return id
      })
    } catch {
      // 事前記録の永続化自体に失敗したためsocketは開かない。予約は別Txで全額返却を試みる
      await withTx(pool, async (tx) => {
        const r = await getReservationForRun(tx, runId)
        if (r && r.state === 'reserved') await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'pre_dispatch_record_commit_failed' })
      }).catch(() => {})
      return { ok: false, httpSent: false, stage: 'pre-record-commit', code: 'PRE_DISPATCH_RECORD_COMMIT_FAILED' }
    }
  }

  if (debugCrashAfter === 'after_pre_record_commit') {
    process.kill(process.pid, 'SIGKILL')
    return { ok: false }
  }

  // (4) dispatch_started へ遷移してcommit（このTx内でAUTH/期限/取消を再確認）
  let preDispatch
  try {
    preDispatch = await withTx(pool, async (tx) => {
      const run = (await tx.query(`select status from siso.runs where id=$1 for update`, [runId])).rows[0]
      const expOk = (await tx.query(`select (expires_at > now()) as ok from c2_poc.previews where id=$1`, [expected.previewId])).rows[0]?.ok
      const allowedByHook = preAuthCheck ? await preAuthCheck(tx) : true
      if (!run || run.status === 'cancelled' || !expOk || !allowedByHook) {
        await tx.query(`update siso.attempts set outcome='denied' where id=$1 and outcome='send_pending'`, [attemptId])
        const r = await getReservationForRun(tx, runId)
        if (r && r.state === 'reserved') await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'pre_dispatch_recheck_denied' })
        await insertAttemptEvent(tx, { attemptId, commState: 'denied', costState: 'released', meta: { reason: !expOk ? 'expired' : 'auth_or_state_recheck' } })
        return { go: false, code: 'PRE_DISPATCH_RECHECK_DENIED' }
      }
      const cas = await tx.query(`update siso.attempts set outcome='dispatch_started' where id=$1 and outcome='send_pending'`, [attemptId])
      if ((cas.rowCount ?? 0) !== 1) throw new Error('dispatch_started_cas_failed')
      await insertAttemptEvent(tx, { attemptId, commState: 'dispatch_started', costState: 'reserved', meta: { requestBodySha256: partCheck.bodySha, pinnedIp } })
      return { go: true }
    })
  } catch {
    // 並行Workerに先に遷移された等のCAS衝突はHTTP送信せず安全側に退出
    return { ok: false, httpSent: false, stage: 'dispatch-cas', code: 'CONCURRENT_DISPATCH_TRANSITION_OR_COMMIT_FAILED' }
  }
  if (!preDispatch.go) return { ok: false, httpSent: false, stage: 'dispatch-check', code: preDispatch.code }

  // dispatch_started commit直後・socket前の強制killポイント（S6障害注入専用の明示パラメータ）
  if (debugCrashAfter === 'after_dispatch_commit_before_socket') {
    process.kill(process.pid, 'SIGKILL')
    return { ok: false }
  }

  // 開始直前にAbortされていればsocketを開かず未送信確定（failed_before_dispatch・全額返却）
  if (signal?.aborted) {
    await withTx(pool, async (tx) => {
      await tx.query(`update siso.attempts set outcome='failed_before_dispatch' where id=$1 and outcome='dispatch_started'`, [attemptId])
      await transitionCostInTx(tx, { runId, targetCostState: 'released', reason: 'aborted_before_socket' })
      await insertAttemptEvent(tx, { attemptId, commState: 'failed_before_dispatch', costState: 'released', meta: { reason: 'aborted_before_socket' } })
    })
    return { ok: false, httpSent: false, stage: 'pre-socket-abort', code: 'ABORTED_BEFORE_SEND' }
  }

  // (5) 実HTTP送信：lookup injectionで検査済みIPへピン留め。リダイレクトは追従しない
  const isHttpsPhysical = transport?.physicalProtocol === 'https'
  const transportImpl = isHttpsPhysical ? https : http
  const lookupStats = { calls: 0, returned: [] }
  const lookupFn = createPinnedLookup(pinnedIp, lookupStats)
  const physicalPort = transport?.stubPort || (isHttpsPhysical ? 443 : 80)

  const httpResult = await new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let aborted = false
    const finish = (v) => { if (!settled) { settled = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(v) } }
    const req = transportImpl.request({
      hostname: logicalHostname, // 論理ホスト名を渡し、lookupフックがpinnedIpを返す（TLSでもSNI/証明書名は元ホスト名）
      port: physicalPort,
      path: uCheck.url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: normalizedHeadersForWire(partCheck.bodyBuf, apiKey),
        'Content-Length': String(partCheck.bodyBuf.length),
      },
      agent: false,
      lookup: lookupFn,
      ...(isHttpsPhysical ? { servername: logicalHostname, rejectUnauthorized: true } : {}),
    }, (res) => {
      const chunks = []
      let size = 0
      res.on('data', (c) => {
        size += c.length
        if (size <= 16 * 1024 * 1024) chunks.push(c)
      })
      res.on('end', () => finish({ kind: 'response', statusCode: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', (e) => finish({ kind: 'network', error: e.message }))
    })
    const timer = setTimeout(() => { timedOut = true; req.destroy(new Error('c2_timeout')) }, Math.min(Math.max(1, timeoutMs), 300_000))
    const onAbort = () => { aborted = true; req.destroy(new Error('c2_abort')) }
    signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', (e) => {
      if (timedOut) return finish({ kind: 'timeout' })
      if (aborted || signal?.aborted) return finish({ kind: 'aborted_after_start' })
      finish({ kind: 'network', error: redactSecret(e.message || '', apiKey).slice(0, 200) })
    })
    req.write(partCheck.bodyBuf)
    req.end()
  })

  const finishUnknown = async (kind) => withTx(pool, async (tx) => {
    await tx.query(`update siso.attempts set outcome='unknown' where id=$1 and outcome='dispatch_started'`, [attemptId])
    const r = await getReservationForRun(tx, runId)
    let costState = 'uncertain'
    if (r && r.state === 'reserved') {
      await transitionCostInTx(tx, { runId, targetCostState: 'uncertain', reason: kind })
    } else if (r) costState = r.state
    await insertAttemptEvent(tx, { attemptId, commState: 'unknown', costState, meta: { transportError: kind, requestBodySha256: partCheck.bodySha } })
    await tx.query(`update siso.runs set status='failed', finalized_at=now(), result=$2 where id=$1`, [runId, JSON.stringify({ failureCode: 'transfer_unknown', transferState: 'unknown', attemptId })])
    return costState
  })

  if (httpResult.kind !== 'response') {
    const costState = await finishUnknown(httpResult.kind)
    return { ok: false, httpSent: true, transportStatus: httpResult.kind, commState: 'unknown', costState, attemptId, requestBodySha256: partCheck.bodySha, code: `HTTP_${httpResult.kind.toUpperCase()}` }
  }

  const requestId = extractRequestId(new Headers(httpResult.headers || {}), (() => { try { return JSON.parse(httpResult.text) } catch { return null } })())

  // 応答受信をAttemptに記録してcommitしてから呼び出し元へ返す（通信状態と費用状態は別軸）
  await withTx(pool, async (tx) => {
    await tx.query(
      `update siso.attempts set outcome='response_received', result=(coalesce(result,'{}')::jsonb || $2::jsonb)::text where id=$1 and outcome='dispatch_started'`,
      [attemptId, JSON.stringify({ httpStatus: httpResult.statusCode, providerRequestId: requestId, completedAt: new Date().toISOString() })],
    )
    const r = await getReservationForRun(tx, runId)
    await insertAttemptEvent(tx, { attemptId, commState: 'response_received', costState: r?.state || 'reserved', meta: { httpStatus: httpResult.statusCode, providerRequestId: requestId } })
  })

  // リダイレクトは絶対に追従しない（初期3xx応答を拒否として返す。追従先への通信は発生しない）
  if (httpResult.statusCode >= 300 && httpResult.statusCode < 400) {
    await withTx(pool, async (tx) => {
      const r = await getReservationForRun(tx, runId)
      if (r && r.state === 'reserved') await transitionCostInTx(tx, { runId, targetCostState: 'uncertain', reason: 'redirect_response_conservative' })
      await insertAttemptEvent(tx, { attemptId, commState: 'response_received', costState: 'uncertain', meta: { policyRejection: 'redirect_rejected', httpStatus: httpResult.statusCode } })
    })
    return { ok: false, httpSent: true, commState: 'response_received', policyRejection: 'redirect_rejected', statusCode: httpResult.statusCode, attemptId, requestId }
  }

  if (debugCrashAfter === 'after_http_response_before_settle') {
    process.kill(process.pid, 'SIGKILL')
    return { ok: false }
  }

  return { ok: true, httpSent: true, commState: 'response_received', statusCode: httpResult.statusCode, bodyText: httpResult.text, headers: httpResult.headers, requestId, requestBodySha256: partCheck.bodySha, attemptId, lookupStats, pinnedIp }
}

// Authorizationは検証済みapiKeyのみから生成し、headers経由の任意値を使い回さない（別origin流出・CRLF注入防止）
function normalizedHeadersForWire(bodyBuf, apiKey) {
  void bodyBuf
  return `Bearer ${apiKey}`
}
