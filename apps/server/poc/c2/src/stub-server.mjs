import http from 'node:http'
import { createHash } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'

// Phase C2 PoC専用のローカルstub受信サーバー。
// 8080: 主受信ポート、8081: redirect/別origin追従の検出専用の副受信ポート（localPortで区別して件数集計する）
// 受信本文はメモリ内にのみ保持し、永続ログには件数・時刻・method・header名・body hash・localPort・接続元だけを書く。
const ledgerPath = process.env.STUB_LEDGER_PATH || '/tmp/stub-ledger.ndjson'
const port = Number(process.env.STUB_PORT || 8080)
const secondaryPort = Number(process.env.STUB_SECONDARY_PORT || 8081)
const entries = []
const bodies = new Map()
let seq = 0
let behavior = { mode: 'normal' }

async function handleRequest(req, res) {
  const localPort = req.socket.localPort
  const url = new URL(req.url || '/', 'http://stub.internal')
  if (req.method === 'GET' && url.pathname === '/__health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, total: entries.length }))
    return
  }
  if (url.pathname.startsWith('/__control/')) {
    let raw = ''
    for await (const chunk of req) { raw += chunk }
    if (url.pathname === '/__control/stats') {
      const p = url.searchParams.get('localPort')
      const filtered = p ? entries.filter((e) => e.localPort === Number(p)) : entries
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ total: filtered.length, entries: filtered, behavior }))
      return
    }
    if (url.pathname === '/__control/behavior' && req.method === 'POST') {
      behavior = raw ? JSON.parse(raw) : { mode: 'normal' }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, behavior }))
      return
    }
    if (url.pathname === '/__control/body') {
      const seqNum = Number(url.searchParams.get('seq') || new URLSearchParams(raw).get('seq'))
      const bodyBuf = bodies.get(seqNum)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ bodyBase64: bodyBuf ? bodyBuf.toString('base64') : '' }))
      return
    }
    if (url.pathname === '/__control/clear-memory' && req.method === 'POST') {
      bodies.clear()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }
  }

  const chunks = []
  let size = 0
  ;(async () => {
    for await (const chunk of req) {
      chunks.push(chunk)
      size += chunk.length
      if (size > 32 * 1024 * 1024) break
    }
    const body = Buffer.concat(chunks)
    seq += 1
    const mySeq = seq
    const headerNames = Object.keys(req.headers).sort()
    const authHeader = req.headers.authorization
    const entry = {
      seq: mySeq,
      at: new Date().toISOString(),
      method: req.method,
      path: url.pathname,
      localPort,
      headerNames,
      hasAuthorization: typeof authHeader === 'string' && authHeader.length > 0,
      bodySha256: createHash('sha256').update(body).digest('hex'),
      bodyBytes: body.length,
      remoteAddress: req.socket.remoteAddress ?? null,
    }
    bodies.set(mySeq, body)
    if (bodies.size > 200) bodies.delete(bodies.keys().next().value)
    entries.push(entry)
    writeFileSync(`${ledgerPath}.meta.json`, JSON.stringify({ total: entries.length }), 'utf8')
    appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, 'utf8')
    respond(body)
  })().catch(() => { if (!res.destroyed) res.destroy() })

  const sendJson = (status, obj, extraHeaders = {}) => {
    if (res.destroyed || res.writableEnded) return
    res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders })
    res.end(JSON.stringify(obj))
  }
  const makeOkBody = (receivedBody, current) => {
    const parsed = (() => { try { return JSON.parse(receivedBody.toString('utf8')) } catch { return null } })()
    return {
      id: current.requestId ?? 'c2-stub-req-0001',
      object: 'chat.completion',
      model: current.responseModel ?? parsed?.model ?? 'c2-model-a',
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify([{ regionId: 'r1', state: 'evaluated', findings: [{ id: 'f1', kind: 'no_issue', evidence: 'synthetic stub ok' }] }]) } }],
      usage: current.usage ?? { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160, cost: 0.0023 },
    }
  }
  function respond(receivedBody) {
    const current = behavior
    if (current.mode === 'hang') return
    if (current.mode === 'delay') { setTimeout(() => sendJson(200, makeOkBody(receivedBody, current)), current.delayMs ?? 300); return }
    if (current.mode === 'redirect') { sendJson(current.status ?? 307, { error: { message: 'redirected' } }, { location: current.location }); return }
    if (current.mode === 'status') { sendJson(current.status ?? 500, current.body ?? { error: { message: 'injected error' } }); return }
    if (current.mode === 'reset') { req.socket.destroy(); return }
    sendJson(200, makeOkBody(receivedBody, current))
  }
}

const s1 = http.createServer(handleRequest)
const s2 = http.createServer(handleRequest)
s1.listen(port, '0.0.0.0', () => console.log(`c2 stub primary listening on ${port}`))
s2.listen(secondaryPort, '0.0.0.0', () => console.log(`c2 stub secondary (redirect target detector) listening on ${secondaryPort}`))
process.on('SIGTERM', () => { s1.close(); s2.close(); setTimeout(() => process.exit(0), 50) })
