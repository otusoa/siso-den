import http from 'node:http'
import { sha256Bytes } from './canon.ts'

// C2製品テスト・ローカル検証専用の stub 受信サーバー（127.0.0.1 にのみ bind する）。
// 外部Providerではなく、リクエストの model・regionId を読み取って OpenAI 互換の合成応答を返す。
export type StubBehavior =
  | { mode: 'normal' }
  | { mode: 'delay'; delayMs: number }
  | { mode: 'redirect'; status?: number; location: string }
  | { mode: 'status'; status: number }

export type StubReceived = {
  seq: number
  path: string
  method: string
  bodySha256: string
  model: string | null
  dummyBearerOnly: boolean
}

export async function startC2LocalStub(options: { port?: number; behavior?: StubBehavior; responseModel?: string } = {}) {
  const entries: StubReceived[] = []
  let behavior: StubBehavior = options.behavior ?? { mode: 'normal' }
  let seq = 0

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/__stats') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ total: entries.length }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/__behavior') {
      let raw = ''
      for await (const c of req) raw += c
      behavior = raw ? JSON.parse(raw) as StubBehavior : { mode: 'normal' }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const body = Buffer.concat(chunks)
    seq += 1
    const auth = req.headers.authorization
    const parsed = (() => { try { return JSON.parse(body.toString('utf8')) } catch { return null } })() as {
      model?: string
      messages?: Array<{ content?: Array<{ type?: string; text?: string }> }>
    } | null

    // 受信したHTTPリクエストは到着時点で計上する（timeoutで応答未完了でも「サーバーに届いた1回」が分かる）
    entries.push({
      seq, path: url.pathname, method: req.method || '',
      bodySha256: sha256Bytes(body), model: parsed?.model ?? null,
      dummyBearerOnly: typeof auth === 'string' && auth.startsWith('Bearer ') && auth.length < 80 && !auth.includes('sk-'),
    })

    const current = behavior
    const sendJson = (status: number, obj: unknown, extra: Record<string, string> = {}) => {
      if (res.destroyed || res.writableEnded) return
      res.writeHead(status, { 'content-type': 'application/json', ...extra })
      res.end(JSON.stringify(obj))
    }
    const respond = () => {
      if (current.mode === 'redirect') {
        sendJson(current.status ?? 307, { error: { message: 'redirect' } }, { location: current.location })
        return
      }
      if (current.mode === 'status') {
        sendJson(current.status, { error: { message: 'injected status' } })
        return
      }
      const textPart = parsed?.messages?.[0]?.content?.find(p => p.type === 'text')?.text ?? ''
      const ocrIdx = textPart.indexOf('OCR文字列:\n')
      let regionIds: string[] = ['r1']
      try {
        const parsedOcr = JSON.parse(ocrIdx >= 0 ? textPart.slice(ocrIdx + 'OCR文字列:\n'.length) : '{}')
        if (Array.isArray(parsedOcr.regionList) && parsedOcr.regionList.length) {
          regionIds = parsedOcr.regionList.map((r: { regionId: string }) => String(r.regionId))
        }
      } catch { /* フォールバックの regionId を使う */ }
      const content = JSON.stringify(regionIds.map((regionId, idx) => ({
        regionId, state: 'evaluated', findings: [{ id: `f${idx + 1}`, kind: 'no_issue', evidence: 'local stub synthetic no_issue' }],
      })))
      sendJson(200, {
        id: `c2-local-stub-${seq}`,
        object: 'chat.completion',
        model: options.responseModel ?? parsed?.model ?? 'unknown',
        choices: [{ index: 0, message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160, cost: 0.0023 },
      })
    }

    if (behavior.mode === 'delay') {
      setTimeout(respond, behavior.delayMs)
    } else {
      respond()
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('stub_bind_failed')
  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    entries,
    setBehavior(next: StubBehavior) { behavior = next },
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()))
      server.closeAllConnections?.()
    },
  }
}
