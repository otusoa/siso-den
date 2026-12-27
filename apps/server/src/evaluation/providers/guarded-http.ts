import { createHash } from 'node:crypto'
import type { ProviderErrorClass } from './types.ts'

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>

export type HttpExecutionResult =
  | { ok: true; status: number; text: string; headers: Headers; requestBodySha256: string }
  | {
      ok: false
      errorClass: ProviderErrorClass
      message: string
      httpStatus: number | null
      ambiguous: boolean
      durationMs: number
      requestId: string | null
      requestBodySha256?: string
    }

export const sha256Hex = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

// エラーメッセージ・本文にAPIキーが混入しても外へ出さないためのマスク
export function redactSecret(text: string, secret: string): string {
  let out = text
  if (secret) out = out.split(secret).join('[REDACTED]')
  return out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]').slice(0, 2000)
}

// 接続先Base URLの検査。平文httpはローカル検証用のloopbackに限り許可し、URL内の認証情報を禁止する。
export function validateBaseUrl(baseUrl: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL
  try {
    url = new URL(baseUrl)
  } catch {
    return { ok: false, reason: 'base_url_invalid_url' }
  }
  if (url.username || url.password || url.search || url.hash) {
    return { ok: false, reason: 'base_url_must_not_contain_credentials_or_query' }
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    return { ok: false, reason: 'base_url_requires_https_except_loopback' }
  }
  return { ok: true, url }
}

export function joinEndpoint(baseUrl: string, suffix: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${suffix.replace(/^\/+/, '')}`
}

export function extractRequestId(headers: Headers, parsedBody: unknown): string | null {
  for (const name of ['x-opencode-log-id', 'msh-request-id', 'x-request-id', 'x-goog-request-id']) {
    const v = headers.get(name)
    if (v) return v.slice(0, 200)
  }
  if (parsedBody && typeof parsedBody === 'object') {
    const b = parsedBody as Record<string, unknown>
    for (const key of ['request_id', 'id', 'responseId']) {
      if (typeof b[key] === 'string' && b[key]) return (b[key] as string).slice(0, 200)
    }
  }
  return null
}

export function classifyHttpError(status: number, rawBody: string): { errorClass: ProviderErrorClass; message: string } {
  let code = ''
  let msg = rawBody.slice(0, 500)
  try {
    const j = JSON.parse(rawBody) as { error?: { message?: unknown; code?: unknown; type?: unknown }; message?: unknown; code?: unknown }
    const e = j?.error
    if (e && typeof e === 'object') {
      msg = typeof e.message === 'string' ? e.message : msg
      code = String(e.code ?? e.type ?? '')
    } else {
      msg = typeof j?.message === 'string' ? j.message : msg
      code = String(j?.code ?? '')
    }
  } catch { /* JSONでないエラー本文はそのまま扱う */ }
  const probe = `${code} ${msg}`.toLowerCase()
  if (status === 401) return { errorClass: 'auth_failed', message: msg || 'unauthorized' }
  if (status === 403) return { errorClass: 'forbidden', message: msg || 'forbidden' }
  if (status === 429 || /throttling|rate.?limit/.test(probe)) return { errorClass: 'rate_limited', message: msg || 'rate limited' }
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    // 「モデルが画像非対応」という400エラー（model does not support image）をモデル不存在と誤分類しないよう画像語句を優先する
    if (/image|vision|multimodal|mime|media|pixel|resolution/.test(probe)) {
      return { errorClass: 'invalid_image', message: msg || 'invalid image input' }
    }
    if (status === 400 && /model.*(not found|does not exist)|model_not_found|invalid_model/.test(probe)) {
      return { errorClass: 'model_not_found', message: msg || 'model not found' }
    }
    return { errorClass: 'invalid_request', message: msg || 'invalid request' }
  }
  if (status === 404) return { errorClass: 'model_not_found', message: msg || 'model not found' }
  if (status >= 300 && status < 400) return { errorClass: 'invalid_config', message: `unexpected_redirect_${status}` }
  return { errorClass: 'server_error', message: msg || `http_${status}` }
}

export type GuardedPostArgs = {
  url: string
  headers: Record<string, string>
  bodyString: string
  apiKey: string
  timeoutMs: number
  signal?: AbortSignal
  expectedBodySha256?: string
  fetchImpl?: FetchLike
}

// AI-H PEP / Guarded Fetch: 送信直前のペイロード束縛・リダイレクト非追跡・タイムアウトと外部Abortの区別・秘密情報のマスク
export async function guardedPostJson(args: GuardedPostArgs): Promise<HttpExecutionResult> {
  const started = Date.now()
  const bodyHash = sha256Hex(args.bodyString)
  if (args.expectedBodySha256 && args.expectedBodySha256 !== bodyHash) {
    return {
      ok: false, errorClass: 'invalid_config', message: 'request_body_hash_mismatch', httpStatus: null,
      ambiguous: false, durationMs: Date.now() - started, requestId: null, requestBodySha256: bodyHash,
    }
  }
  if (args.signal?.aborted) {
    return {
      ok: false, errorClass: 'aborted', message: 'aborted_before_send', httpStatus: null,
      ambiguous: false, durationMs: Date.now() - started, requestId: null, requestBodySha256: bodyHash,
    }
  }
  const timeoutMs = Math.max(1, Math.min(args.timeoutMs, 300_000))
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true }, timeoutMs)
  const signal = args.signal ? AbortSignal.any([args.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
  const doFetch = args.fetchImpl ?? ((u: string | URL, init?: RequestInit) => fetch(u, init))
  try {
    const response = await doFetch(args.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...args.headers },
      body: args.bodyString,
      redirect: 'manual',
      signal,
    })
    // リダイレクトは一切追わない（認証ヘッダの別ホスト流出を防ぐ）
    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false, errorClass: 'invalid_config', message: `unexpected_redirect_${response.status}`, httpStatus: response.status,
        ambiguous: false, durationMs: Date.now() - started, requestId: extractRequestId(response.headers, null),
        requestBodySha256: bodyHash,
      }
    }
    const contentLength = Number(response.headers.get('content-length') ?? 0)
    if (Number.isFinite(contentLength) && contentLength > 32 * 1024 * 1024) {
      return {
        ok: false, errorClass: 'server_error', message: 'response_too_large', httpStatus: response.status,
        ambiguous: true, durationMs: Date.now() - started, requestId: extractRequestId(response.headers, null),
        requestBodySha256: bodyHash,
      }
    }
    const text = await response.text()
    const trimmed = text.length > 16 * 1024 * 1024 ? text.slice(0, 16 * 1024 * 1024) : text
    let parsed: unknown = null
    try { parsed = JSON.parse(trimmed) } catch { /* エラー分類側で非JSON本文を扱う */ }
    const requestId = extractRequestId(response.headers, parsed)
    if (!response.ok) {
      const classified = classifyHttpError(response.status, redactSecret(trimmed, args.apiKey))
      return {
        ok: false,
        errorClass: classified.errorClass,
        // 429・401・404・400系などの事前拒否は課金対象外。5xxはサーバー内部で課金が起きた可能性があるため ambiguous にする
        message: classified.message,
        httpStatus: response.status,
        ambiguous: response.status >= 500,
        durationMs: Date.now() - started,
        requestId,
        requestBodySha256: bodyHash,
      }
    }
    return { ok: true, status: response.status, text: trimmed, headers: response.headers, requestBodySha256: bodyHash }
  } catch (error) {
    const durationMs = Date.now() - started
    if (args.signal?.aborted) {
      return {
        ok: false, errorClass: 'aborted', message: 'aborted', httpStatus: null,
        ambiguous: true, durationMs, requestId: null, requestBodySha256: bodyHash,
      }
    }
    if (timedOut || (error instanceof Error && error.name === 'TimeoutError')) {
      return {
        ok: false, errorClass: 'timeout', message: `request_timeout_${timeoutMs}ms`, httpStatus: null,
        ambiguous: true, durationMs, requestId: null, requestBodySha256: bodyHash,
      }
    }
    const message = redactSecret(error instanceof Error ? error.message : String(error), args.apiKey)
    return {
      ok: false, errorClass: 'network_error', message, httpStatus: null,
      ambiguous: true, durationMs, requestId: null, requestBodySha256: bodyHash,
    }
  } finally {
    clearTimeout(timer)
  }
}
