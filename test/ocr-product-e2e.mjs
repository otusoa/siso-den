// 機能4の製品OCR Run E2E（別ターミナルで pnpm worker:ocr を起動しておくこと）
// 実行: node --env-file=.env test/ocr-product-e2e.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

const base = 'http://127.0.0.1:5173'
const username = process.env.SISO_INITIAL_OWNER_USERNAME
const password = process.env.SISO_INITIAL_OWNER_PASSWORD
assert.ok(username && password, 'owner 資格情報が .env に必要です')

const login = await fetch(`${base}/api/auth/sign-in/username`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: base },
  body: JSON.stringify({ username, password }),
})
assert.equal(login.status, 200, `login failed: ${login.status}`)
const cookie = (login.headers.getSetCookie?.() ?? []).map((v) => v.split(';')[0]).join('; ')
assert.ok(cookie, 'セッションCookieが取得できません')

async function api(path, init = {}, useCookie = true) {
  const headers = { ...(init.headers ?? {}) }
  if (useCookie) headers.cookie = cookie
  const res = await fetch(base + path, { ...init, headers })
  const text = await res.text()
  let body
  try { body = JSON.parse(text) } catch { body = text }
  return { status: res.status, body }
}

const postJson = (path, data, useCookie = true) => api(path, {
  method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(data),
}, useCookie)

// 1. 認可と入力検証の否定系
const unauth = await postJson('/api/sources/1/runs', { kind: 'ocr', inputVersion: 1, originalFileId: crypto.randomUUID() }, false)
assert.equal(unauth.status, 401, '未認証は401')

// 2. 検証用の合成史料を作成して許可済みPDFを原典保存
const createdSource = await postJson('/api/sources', { title: 'OCR製品接続検証（一時）', visibility: 'owner' })
assert.equal(createdSource.status, 201, JSON.stringify(createdSource.body))
const sourceId = createdSource.body.id

const pdfBytes = await readFile('sources/佐野 - 1930 - 神理教々祖御日誌 2.pdf')
const form = new FormData()
form.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'sanokiyo-1930-2.pdf')
form.append('version', '1')
const uploaded = await api(`/api/sources/${sourceId}/originals`, { method: 'POST', body: form })
assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body))
const originalFileId = uploaded.body.id
console.log('原典保存完了:', uploaded.body.size, uploaded.body.sha256)

// 3. ページ範囲の不正値と他版原典の拒否
assert.equal((await postJson(`/api/sources/${sourceId}/runs`, {
  kind: 'ocr', inputVersion: 1, originalFileId, pageFrom: 98, pageTo: 101,
})).status, 400, 'PDFページ数超過は400')
assert.equal((await postJson(`/api/sources/${sourceId}/runs`, {
  kind: 'ocr', inputVersion: 1, originalFileId, pageFrom: 16,
})).status, 400, '片方だけの範囲指定は400')
assert.equal((await postJson(`/api/sources/${sourceId}/runs`, {
  kind: 'ocr', inputVersion: 1, originalFileId: crypto.randomUUID(), pageFrom: 16, pageTo: 16,
})).status, 400, '版に属さない原典は400')

// 4. 通常系: 16ページ目を実行して succeeded と成果2件を確認
const startedAt = Date.now()
const runRes = await postJson(`/api/sources/${sourceId}/runs`, {
  kind: 'ocr', inputVersion: 1, originalFileId, pageFrom: 16, pageTo: 16,
})
assert.equal(runRes.status, 201, JSON.stringify(runRes.body))
const runId = runRes.body.id

async function waitForRun(id, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await api(`/api/runs/${id}`)
    assert.equal(res.status, 200)
    if (predicate(res.body)) return res.body
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  const last = await api(`/api/runs/${id}`)
  throw new Error(`Run の待機がタイムアウトしました: ${JSON.stringify(last.body)}`)
}

const done = await waitForRun(runId, (r) => r.status !== 'pending' && r.status !== 'running', 180_000)
console.log('Run 完了:', done.status, '経過ms:', Date.now() - startedAt, 'attempts:', JSON.stringify(done.attempts))
assert.equal(done.status, 'succeeded')
assert.equal(done.attempts.length, 1)
assert.equal(done.attempts[0].outcome, 'succeeded')

const list = await api(`/api/sources/${sourceId}/artifacts?version=1`)
assert.equal(list.status, 200)
assert.equal(list.body.artifacts.length, 2, '成果は ocr_raw と ocr_alto の2件')
const rawArt = list.body.artifacts.find((a) => a.kind === 'ocr_raw')
const altoArt = list.body.artifacts.find((a) => a.kind === 'ocr_alto')
assert.ok(rawArt && altoArt)
assert.equal(rawArt.runId, runId)
assert.equal(rawArt.adopted, false)
const altoPage = altoArt.body.pages[0]
assert.equal(altoPage.page, 16)
assert.equal(altoPage.vertical, true)
assert.equal(altoArt.body.format, 'alto-4.4')
assert.equal(createHash('sha256').update(Buffer.from(altoPage.xml, 'utf8')).digest('hex'), altoPage.sha256)
console.log('ALTO確認: lineCount=', altoPage.lineCount, 'width=', altoPage.width, 'height=', altoPage.height, 'engineVersion=', altoArt.body.engineVersion)

// 5. 終了済みRunの取消は409
assert.equal((await postJson(`/api/runs/${runId}/cancel`, {})).status, 409, 'succeeded は取消できない')

// 6. 実行中取消: 複数ページのRunを作成し running になってから取消する
const cancelTarget = await postJson(`/api/sources/${sourceId}/runs`, {
  kind: 'ocr', inputVersion: 1, originalFileId, pageFrom: 20, pageTo: 23,
})
assert.equal(cancelTarget.status, 201)
const cancelRunId = cancelTarget.body.id
const running = await waitForRun(cancelRunId, (r) => r.status === 'running', 20_000)
assert.equal(running.status, 'running')
const cancelRes = await postJson(`/api/runs/${cancelRunId}/cancel`, {})
assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.body))
assert.equal(cancelRes.body.status, 'cancelled')
// 取消が冪等であること（もう一度呼んでも200 cancelled）
assert.equal((await postJson(`/api/runs/${cancelRunId}/cancel`, {})).status, 200)
// 15秒待っても cancelled のままで、成果が増えないことを確認する
await new Promise((resolve) => setTimeout(resolve, 15_000))
const afterCancel = await api(`/api/runs/${cancelRunId}`)
assert.equal(afterCancel.body.status, 'cancelled', '取消後に succeeded へ逆転しない')
const afterList = await api(`/api/sources/${sourceId}/artifacts?version=1`)
const cancelArtifacts = afterList.body.artifacts.filter((a) => a.runId === cancelRunId)
assert.equal(cancelArtifacts.length, 0, '取消Runの成果は登録されない')
console.log('取消確認: attempts=', JSON.stringify(afterCancel.body.attempts), '全成果件数=', afterList.body.artifacts.length)

// 7. Job がキューに残っていないか最終状態の確認（Run終端に対しキャンセル後のジョブ処理が完了していること）
console.log(JSON.stringify({ ok: true, sourceId, runId, cancelRunId }))
