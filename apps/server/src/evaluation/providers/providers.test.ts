import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, test } from 'node:test'
import type { PoolClient } from 'pg'
import { readFileSync } from 'node:fs'
import { readEvaluation } from '../results.ts'
import { sha256Hex } from '../manifest.ts'
import { usdToReservedCents } from './common.ts'
import type { ProviderSettings } from './config.ts'
import { loadProviderSettings, safeBaseUrlForLog } from './config.ts'
import { createOpenAICompatibleAdapter } from './openai-compatible.ts'
import { createProviderEvaluationBoundary, PRODUCT_EVAL_PROMPT_VERSION } from './bridge.ts'
import { parseQaResponseWithZod, loadLabeledSyntheticDataset } from './comparison.ts'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BudgetHooks, BudgetScopeConfig, ProviderKind } from './types.ts'

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const KINDS: ProviderKind[] = ['moonshot', 'qwen', 'gemini']

const goodBodyForRegion = (regionId: string, text = '一致しています') => JSON.stringify([{
  regionId, state: 'evaluated',
  findings: [{ id: 'f1', kind: 'no_issue', evidence: text }],
}])

function makeSettings(kind: ProviderKind, baseUrl: string, overrides: Partial<ProviderSettings> = {}): ProviderSettings {
  return {
    kind,
    apiKey: `test-secret-key-${kind}`,
    modelId: `custom-vision-${kind}-v1`,
    baseUrl,
    timeoutMs: 2000,
    maxOutputTokens: 512,
    useOpenCode: true,
    useOpenCodeTokenHelper: false,
    openCodeHelperPath: '',
    ...overrides,
  }
}

type Behavior = {
  status?: number
  headers?: Record<string, string>
  body?: unknown
  rawBody?: string
  delayMs?: number
  destroySocket?: boolean
  redirectTo?: string
}

async function startStub(initial?: Behavior) {
  const state = { behavior: initial ?? {}, requests: [] as { method: string; url: string; headers: Record<string, string | string[] | undefined>; rawBody: string }[] }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      state.requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, rawBody: raw })
      const b = state.behavior
      if (b.destroySocket) {
        res.socket?.destroy()
        return
      }
      const run = () => {
        if (b.redirectTo) {
          res.writeHead(302, { Location: b.redirectTo })
          res.end()
          return
        }
        res.writeHead(b.status ?? 200, { 'Content-Type': 'application/json', ...(b.headers ?? {}) })
        res.end(b.rawBody ?? JSON.stringify(b.body ?? {}))
      }
      if (b.delayMs) setTimeout(run, b.delayMs)
      else run()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    state,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

// DB不要のテスト用メモリ予算フック（挙動はDB台帳と同じルールで検証する）
function makeMemoryBudget(config: BudgetScopeConfig) {
  const state = { globalUsed: 0, globalReserved: 0, providerUsed: 0, providerReserved: 0, executions: 0 }
  const hooks: BudgetHooks = {
    providerKey: 'test', config,
    async reserveInTx(_tx: PoolClient, estimate: number) {
      if (estimate > config.maxRequestCents) return { ok: false, code: 'request_cap_exceeded' as const }
      if (state.executions >= config.maxRequests) return { ok: false, code: 'run_count_exceeded' as const }
      if (state.globalUsed + state.globalReserved + estimate > config.globalLimitCents ||
          state.providerUsed + state.providerReserved + estimate > config.providerLimitCents) {
        return { ok: false, code: 'budget_denied' as const }
      }
      state.globalReserved += estimate
      state.providerReserved += estimate
      state.executions += 1
      return { ok: true }
    },
    async settleInTx(_tx: PoolClient, args: { reservedCents: number; chargedCents: number }) {
      state.globalReserved -= args.reservedCents
      state.providerReserved -= args.reservedCents
      state.globalUsed += args.chargedCents
      state.providerUsed += args.chargedCents
    },
  }
  return { state, hooks }
}

const dummyTx = null as unknown as PoolClient
const emptyManifestPayload = JSON.stringify({
  purpose: 'ocr_evaluate', promptVersion: 'qa07-product-mock-v1', display: 'markers',
  regions: [{ id: 'r1', page: 1, rect: [10, 10, 80, 40], text: '潮の香り', imageBase64: PNG_1PX, imageSha256: sha256Hex(Buffer.from(PNG_1PX, 'base64')), pageFromImageOffset: [0, 0], cropTargetRect: [0, 0, 80, 40] }],
})

const servers: (() => Promise<void>)[] = []
after(async () => { for (const s of servers) await s() })
const track = async (b?: Behavior) => { const s = await startStub(b); servers.push(s.close); return s }

function makeBoundary(adapter: ReturnType<typeof createOpenAICompatibleAdapter>, settings: ProviderSettings, budgetConfig?: Partial<BudgetScopeConfig>) {
  const fullBudget: BudgetScopeConfig = { globalLimitCents: 1000, providerLimitCents: 1000, maxRequestCents: 100, maxRequests: 100, ...budgetConfig }
  const mem = makeMemoryBudget(fullBudget)
  const boundary = createProviderEvaluationBoundary({
    adapter, settings, budgetHooks: mem.hooks,
    maxRequestCents: fullBudget.maxRequestCents, realSendEnabled: true,
    allowedSourceIds: [7],
  })
  return { boundary, mem }
}

// 1. Providerごとの正常系・リクエスト形式・Usage・実費・Request ID・Zod契約・秘密情報非含有
for (const kind of KINDS) {
  test(`[${kind}] 正常系: 画像+OCR文字列+プロンプト同時送信・JSON応答・Usage・実請求cost・request ID`, async () => {
    const region = { id: 'r1', page: 1, rect: [10, 10, 80, 40] as [number, number, number, number], text: '潮の香り', lineId: 'line_1' }
    const modelJson = JSON.stringify([{
      regionId: 'r1', state: 'evaluated',
      findings: [{ id: 'ok1', kind: 'no_issue', evidence: '青枠内の文字とOCRが一致' }],
    }])
    const stub = await track({
      headers: { 'x-opencode-log-id': `log-${kind}-123` },
      body: { id: 'chatcmpl-body-id-1', choices: [{ message: { content: '```json\n' + modelJson + '\n```' } }], usage: { prompt_tokens: 500, completion_tokens: 50, total_tokens: 550, cost: 0.0123, opencode: { billing_source: 'balance' } } },
    })
    const settings = makeSettings(kind, stub.baseUrl)
    const adapter = createOpenAICompatibleAdapter(kind, settings)
    const { boundary } = makeBoundary(adapter, settings)

    const perm = await boundary.maySend({ provider: `${adapter.id}`, purpose: 'ocr_evaluate', payload: emptyManifestPayload, sourceId: 7, expectedPayloadHash: sha256Hex(emptyManifestPayload) })
    assert.ok(typeof perm === 'string' && perm.startsWith(`qa08:${kind}:`))
    const called = await boundary.call(emptyManifestPayload, 'transfer-1')
    assert.equal('usageUnits' in called, true, JSON.stringify(called))
    if (!('usageUnits' in called)) return
    assert.equal(called.usageUnits, 550)
    assert.equal(called.chargedCostCents, 2) // $0.0123 = 1.23セント -> 切り上げ2セント（実費はmetaのcostUsdに保持）

    assert.equal(stub.state.requests.length, 1)
    const req = stub.state.requests[0]
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.method, 'POST')
    assert.equal(req.headers.authorization, `Bearer test-secret-key-${kind}`)
    assert.equal(req.url.includes('test-secret-key'), false)
    const sent = JSON.parse(req.rawBody)
    assert.equal(sent.model, `custom-vision-${kind}-v1`)
    assert.equal('temperature' in sent, false) // temperature非対応モデルを考慮し既定では送らない
    assert.equal('response_format' in sent, false) // トップレベル配列契約を壊さないよう既定では json_object を付けない
    assert.equal(sent.messages[0].content[0].type, 'text')
    assert.ok(sent.messages[0].content[0].text.includes('潮の香り'))
    assert.equal(sent.messages[0].content[1].image_url.url, `data:image/png;base64,${PNG_1PX}`)

    // 既存のZod検証器で正常な評価結果として検証できること
    const evaluated = readEvaluation(called.result, [region])
    assert.equal(evaluated[0].state, 'evaluated')
    assert.equal(evaluated[0].findings[0].kind, 'no_issue')
    assert.ok(!JSON.stringify(called).includes('test-secret-key'))
    assert.equal((called.meta as { costUsd: number }).costUsd, 0.0123)
    assert.equal((called.meta as { requestId: string }).requestId, `log-${kind}-123`)
  })
}

test('リクエストボディのペイロードハッシュ束縛とHTTPリダイレクト非追跡（AI-H）', async () => {
  const target = await track({ body: { ok: true } })
  const origin = await track({ redirectTo: target.baseUrl + '/chat/completions' })
  const settings = makeSettings('moonshot', origin.baseUrl)
  const adapter = createOpenAICompatibleAdapter('moonshot', settings)

  // 期待ハッシュ不一致ならfetch自体を呼ばない
  const mismatch = await adapter.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: '潮の香り', prompt: 'p', expectedBodySha256: '0'.repeat(64) })
  assert.equal(mismatch.ok, false)
  assert.equal(origin.state.requests.length, 0)

  // 302リダイレクトを追わず、別サーバーへAuthorizationヘッダを送らない
  const redirected = await adapter.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: '潮の香り', prompt: 'p' })
  assert.equal(redirected.ok, false)
  if (!redirected.ok) assert.equal(redirected.errorClass, 'invalid_config')
  assert.equal(origin.state.requests.length, 1)
  assert.equal(target.state.requests.length, 0)

  // 非loopbackの平文httpは拒否
  const insecure = createOpenAICompatibleAdapter('moonshot', makeSettings('moonshot', 'http://example.com/v1'))
  const insecureRes = await insecure.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: 'x', prompt: 'p' })
  assert.equal(insecureRes.ok, false)
  if (!insecureRes.ok) assert.equal(insecureRes.errorClass, 'invalid_config')
})

// 2. APIキー未設定（モデル未設定も含む）
test('APIキー未設定・モデルID未設定ではHTTP送信0件でFail-Closed', async () => {
  const stub = await track({})
  for (const override of [{ apiKey: undefined }, { modelId: undefined }]) {
    const adapter = createOpenAICompatibleAdapter('moonshot', makeSettings('moonshot', stub.baseUrl, override))
    const res = await adapter.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: 'x', prompt: 'p' })
    assert.equal(res.ok, false)
    if (!res.ok) assert.equal(res.errorClass, 'invalid_config')
  }
  assert.equal(stub.state.requests.length, 0)
})

// 3. 不正なAPIキー: 401とキー混入本文のマスキング
for (const kind of KINDS) {
  test(`[${kind}] 不正なAPIキー(401): auth_failed・キーがエラーメッセージに残らない`, async () => {
    const apiKey = `test-secret-key-${kind}`
    const stub = await track({ status: 401, body: { error: { message: `Incorrect API key ${apiKey} provided`, type: 'incorrect_api_key_error' } } })
    const adapter = createOpenAICompatibleAdapter(kind, makeSettings(kind, stub.baseUrl))
    const res = await adapter.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: 'x', prompt: 'p' })
    assert.equal(res.ok, false)
    if (res.ok) return
    assert.equal(res.errorClass, 'auth_failed')
    assert.equal(res.ambiguous, false)
    assert.equal(res.message.includes(apiKey), false)
    assert.ok(res.message.includes('[REDACTED]'))
  })
}

// 4. モデル未提供・5. 画像入力非対応・8. レート制限
test('モデル未提供(404/400)・画像非対応(400)・レート制限(429)のエラー分類と非ambiguous属性', async () => {
  const stub = await track({ status: 404, body: { error: { message: 'model not found' } } })
  const adapter = createOpenAICompatibleAdapter('qwen', makeSettings('qwen', stub.baseUrl))
  const invoke = () => adapter.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: 'x', prompt: 'p' })

  const m404 = await invoke()
  assert.equal(!m404.ok && m404.errorClass === 'model_not_found', true)

  stub.state.behavior = { status: 400, body: { error: { code: 'model_not_found', message: 'The model does not exist' } } }
  assert.equal((await invoke() as { errorClass: string }).errorClass, 'model_not_found')

  stub.state.behavior = { status: 400, body: { error: { code: 'invalid_parameter', message: 'This model does not support image input, invalid image format' } } }
  assert.equal((await invoke() as { errorClass: string }).errorClass, 'invalid_image')

  stub.state.behavior = { status: 429, body: { error: { message: 'Too many requests', type: 'rate_limit_error' } } }
  const rate = await invoke()
  assert.equal(!rate.ok && rate.errorClass === 'rate_limited' && !rate.ambiguous, true)
  assert.equal(stub.state.requests.length, 4) // 各1回のみ・自動再送なし
})

// 6. 不正JSON（HTTP 200だがモデル本文が非JSON・または契約違反）→ Zod検証で正常扱いしない
test('不正JSON・契約違反JSONはZod検証でinvalid_responseとなり正常評価にならない', () => {
  const geometry = [{ id: 'r1', rect: [0, 0, 100, 50] as [number, number, number, number], lineId: 'line_1', text: '潮の香り' }]
  const nonJson = readEvaluation('これはJSONではありません', geometry)
  assert.equal(nonJson[0].state, 'invalid_response')
  const wrongShape = readEvaluation('{"foo":1}', geometry)
  assert.equal(wrongShape[0].state, 'invalid_response')
  const noIssuePlusIssue = readEvaluation(JSON.stringify([{
    regionId: 'r1', state: 'evaluated',
    findings: [{ id: 'a', kind: 'no_issue', evidence: 'ok' }, { id: 'b', kind: 'issue', issue: 'omission', evidence: '欠落' }],
  }]), geometry)
  assert.equal(noIssuePlusIssue[0].state, 'invalid_response')

  // 比較用QA契約（QA-03の契約: clearにreadingを付けない）のZod検証
  const good = parseQaResponseWithZod(JSON.stringify([{ id: 'P1-1', status: 'clear', evidence: '一致' }]), ['P1-1'])
  assert.equal(good.ok, true)
  const readingOnClear = parseQaResponseWithZod(JSON.stringify([{ id: 'P1-1', status: 'clear', evidence: '一致', reading: 'しお' }]), ['P1-1'])
  assert.equal(readingOnClear.ok, false)
  const extraKey = parseQaResponseWithZod(JSON.stringify([{ id: 'P1-1', status: 'clear', evidence: '一致', score: 1 }]), ['P1-1'])
  assert.equal(extraKey.ok, false)
})

// 7. タイムアウト・11. キャンセル（AbortSignal）の区別
test('タイムアウト(timeout)と外部キャンセル(aborted)を区別し、キャンセル済み事前送信は0回', async () => {
  const stub = await track({ delayMs: 500, body: {} })
  const settings = makeSettings('gemini', stub.baseUrl, { timeoutMs: 5000 })
  const adapter = createOpenAICompatibleAdapter('gemini', settings)
  const input = { images: [{ base64: PNG_1PX, mimeType: 'image/png' as const }], ocrText: 'x', prompt: 'p' }

  const timeoutRes = await adapter.invoke({ ...input, timeoutMs: 40 })
  assert.equal(!timeoutRes.ok && timeoutRes.errorClass === 'timeout' && timeoutRes.ambiguous, true)

  const controller = new AbortController()
  const pending = adapter.invoke({ ...input, signal: controller.signal, timeoutMs: 5000 })
  setTimeout(() => controller.abort(), 30)
  const abortRes = await pending
  assert.equal(!abortRes.ok && abortRes.errorClass === 'aborted', true)

  const before = stub.state.requests.length
  const preAborted = new AbortController()
  preAborted.abort()
  const preRes = await adapter.invoke({ ...input, signal: preAborted.signal })
  assert.equal(!preRes.ok && preRes.errorClass === 'aborted', true)
  assert.equal(stub.state.requests.length, before) // 送信前に拒否
})

// 9. Usage取得失敗（usage欠落・トークン数欠落・料金根拠なし）を0円正常扱いしない
test('Usage取得失敗・cost欠落時は usage_missing(ambiguous) となり正常結果にしない', async () => {
  const content = goodBodyForRegion('r1')
  const stub = await track({ body: { choices: [{ message: { content } }] } })
  const adapter = createOpenAICompatibleAdapter('moonshot', makeSettings('moonshot', stub.baseUrl, { price: undefined }))

  const noUsage = await adapter.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: 'x', prompt: 'p' })
  assert.equal(!noUsage.ok && noUsage.errorClass === 'usage_missing' && noUsage.ambiguous, true)

  stub.state.behavior = { body: { choices: [{ message: { content } }], usage: { prompt_tokens: 10 } } }
  const partialUsage = await adapter.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: 'x', prompt: 'p' })
  assert.equal(!partialUsage.ok && partialUsage.errorClass === 'usage_missing', true)

  // token usage はあるが実費costも料金マスターも無い場合は0円にしない
  stub.state.behavior = { body: { choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } }
  const noCost = await adapter.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: 'x', prompt: 'p' })
  assert.equal(!noCost.ok && noCost.errorClass === 'usage_missing', true)

  // 版付き料金マスターを与えると Usage から計算できる（costSource=price_book）
  const priced = createOpenAICompatibleAdapter('moonshot', makeSettings('moonshot', stub.baseUrl, {
    price: { version: 'price-v-test', inputUsdPerMillion: 2, outputUsdPerMillion: 10 },
  }))
  const viaPrice = await priced.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: 'x', prompt: 'p' })
  assert.equal(viaPrice.ok, true)
  if (viaPrice.ok) {
    assert.equal(viaPrice.costSource, 'price_book')
    assert.equal(viaPrice.costUsd, (10 * 2 + 5 * 10) / 1_000_000)
  }
})

// 結果不明（ソケット破棄による接続切断）・ reconcile が再送しないこと
test('結果不明（接続切断）: network_error(ambiguous) で再送せず、reconcileは照合のみでlostを返す', async () => {
  const stub = await track({ destroySocket: true })
  const adapter = createOpenAICompatibleAdapter('moonshot', makeSettings('moonshot', stub.baseUrl))
  const { boundary } = makeBoundary(adapter, makeSettings('moonshot', stub.baseUrl))
  const perm = await boundary.maySend({ provider: adapter.id, purpose: 'ocr_evaluate', payload: emptyManifestPayload, sourceId: 7 })
  assert.ok(perm)

  const res = await boundary.call(emptyManifestPayload, 'transfer-net-1')
  assert.equal('failed' in res && res.ambiguous, true)
  if ('failed' in res) assert.equal(res.reason, 'network_error')
  assert.equal(await boundary.reconcile('transfer-net-1'), 'lost')
  assert.equal(stub.state.requests.length, 1) // reconcile後も再送されていない
})

// AI-H許諾・許可ソース制限・ペイロード変更の拒否（通信0件）
test('AI-H送信許諾: 許可ソース外・realSend無効・ペイロード改変をすべて通信0件で拒否', async () => {
  const stub = await track({ body: {} })
  const settings = makeSettings('moonshot', stub.baseUrl)
  const adapter = createOpenAICompatibleAdapter('moonshot', settings)
  const mem = makeMemoryBudget({ globalLimitCents: 100, providerLimitCents: 100, maxRequestCents: 10, maxRequests: 10 })
  const strict = createProviderEvaluationBoundary({
    adapter, settings, budgetHooks: mem.hooks, maxRequestCents: 10, realSendEnabled: true, allowedSourceIds: [99],
  })

  // 別史料 sourceId=7 は許諾リスト（99のみ）にないため拒否
  assert.equal(await strict.maySend({ provider: adapter.id, purpose: 'ocr_evaluate', payload: emptyManifestPayload, sourceId: 7 }), false)
  // 許諾を経ずに call へ直接来た場合も拒否（事前コミットした予約を外す側の動作確認はTask DBテストで実施）
  const unapproved = await strict.call(emptyManifestPayload, 't1')
  assert.equal('failed' in unapproved && unapproved.reason === 'transfer_denied', true)

  // 一度許諾したペイロードを改変して呼び出すと拒否される
  const okSettings = makeSettings('moonshot', stub.baseUrl)
  const lax = makeBoundary(createOpenAICompatibleAdapter('moonshot', okSettings), okSettings).boundary
  await lax.maySend({ provider: adapter.id, purpose: 'ocr_evaluate', payload: emptyManifestPayload, sourceId: 7 })
  const tampered = emptyManifestPayload.replace('潮の香り', '別の文字列')
  const changed = await lax.call(tampered, 't2')
  assert.equal('failed' in changed && changed.reason === 'transfer_denied', true)
  assert.equal(stub.state.requests.length, 0)

  // realSendEnabled=false なら一切許諾しない
  const disabled = createProviderEvaluationBoundary({
    adapter, settings, budgetHooks: mem.hooks, maxRequestCents: 10, realSendEnabled: false, allowAllSourcesForTest: true,
  })
  assert.equal(await disabled.maySend({ provider: adapter.id, purpose: 'ocr_evaluate', payload: emptyManifestPayload, sourceId: 7 }), false)
})

// billing_source が balance 以外の場合（OpenCode従量課金の想定外の課金源）
test('課金源(billing_source)がbalance以外なら成果を確定させず、実請求費用のみ精算対象とする', async () => {
  const stub = await track({
    body: { choices: [{ message: { content: goodBodyForRegion('r1') } }], usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.02, opencode: { billing_source: 'go_subscription' } } },
  })
  const settings = makeSettings('qwen', stub.baseUrl, { useOpenCode: true })
  const { boundary } = makeBoundary(createOpenAICompatibleAdapter('qwen', settings), settings)
  await boundary.maySend({ provider: 'x', purpose: 'ocr_evaluate', payload: emptyManifestPayload, sourceId: 7 })
  const res = await boundary.call(emptyManifestPayload, 't-bill')
  assert.equal('failed' in res && res.reason === 'billing_source_denied', true)
  if ('failed' in res) assert.equal(res.chargedCostCents, 2) // $0.02 = 2セントを課金扱いにして予算へ反映する
})

// 予算ガード単体（見積上限・回数上限）の単体確認。DBでの原子予約・並行競合は providers.db.test.ts で検証する
test('予算フックの単体ルール: 1回上限・実行回数上限の判定コード', async () => {
  const strict = makeMemoryBudget({ globalLimitCents: 100, providerLimitCents: 100, maxRequestCents: 2, maxRequests: 2 })
  assert.deepEqual(await strict.hooks.reserveInTx(dummyTx, 3), { ok: false, code: 'request_cap_exceeded' })
  assert.equal((await strict.hooks.reserveInTx(dummyTx, 2)).ok, true)
  await strict.hooks.settleInTx(dummyTx, { reservedCents: 2, chargedCents: 0 })
  assert.deepEqual(strict.state.globalUsed, 0)
  assert.equal(usdToReservedCents(0.000001), 1)
  assert.equal(usdToReservedCents(0), 0)
  assert.equal(PRODUCT_EVAL_PROMPT_VERSION.length > 0, true)
})

// 独立レビュー指摘の回帰テスト
test('HTTP 200 で JSON null や配列のenvelopeが返っても例外を投げず server_error(ambiguous) にする', async () => {
  const stub = await track({ rawBody: 'null' })
  const adapter = createOpenAICompatibleAdapter('moonshot', makeSettings('moonshot', stub.baseUrl))
  const res = await adapter.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: 'x', prompt: 'p' })
  assert.equal(!res.ok && res.errorClass === 'server_error' && res.ambiguous, true)

  stub.state.behavior = { rawBody: '[]' }
  const res2 = await adapter.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: 'x', prompt: 'p' })
  assert.equal(!res2.ok && res2.errorClass === 'server_error', true)
})

test('Gemini直接接続の既定Base URLはOpenAI互換の /v1beta/openai になり、URLにキーを載せない', async () => {
  const settings = loadProviderSettings('gemini', { GEMINI_API_KEY: 'test-gemini-key', GEMINI_MODEL: 'gemini-env-model' })
  assert.equal(settings.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai')
  let capturedUrl = ''
  const fakeFetch = (async (url: string) => {
    capturedUrl = String(url)
    return new Response(JSON.stringify({
      choices: [{ message: { content: goodBodyForRegion('r1') } }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, cost: 0.001 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
  const adapter = createOpenAICompatibleAdapter('gemini', settings, { fetchImpl: fakeFetch })
  const res = await adapter.invoke({ images: [{ base64: PNG_1PX, mimeType: 'image/png' }], ocrText: 'x', prompt: 'p' })
  assert.equal(res.ok, true)
  assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
  assert.equal(capturedUrl.includes('test-gemini-key'), false)
})

test('ログ用Base URLは認証情報・クエリを除去する', () => {
  assert.equal(safeBaseUrlForLog('https://user:pass@example.com/v1?key=secret#frag'), 'https://example.com/v1')
  assert.equal(safeBaseUrlForLog('not a url'), '<invalid_base_url>')
})

test('合成データの許可リスト: 実史料にラベルを付けた任意ディレクトリは拒否する', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa08-unapproved-'))
  try {
    writeFileSync(join(dir, 'review-1.png'), Buffer.from(PNG_1PX, 'base64'))
    writeFileSync(join(dir, 'request.json'), JSON.stringify({ promptVersion: 'v', prompt: 'p', regions: [{ id: 'r1', page: 1, box: [0, 0, 10, 10], ocr: 'x' }] }))
    writeFileSync(join(dir, 'structure.json'), JSON.stringify({ expectedStatuses: { r1: 'clear' } }))
    const h = (n: string) => sha256Hex(readFileSync(join(dir, n)))
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ 'review-1.png': h('review-1.png'), 'request.json': h('request.json'), 'structure.json': h('structure.json') }))
    assert.throws(() => loadLabeledSyntheticDataset(dir), /dataset_not_in_approved_synthetic_allowlist/)
    assert.equal(loadLabeledSyntheticDataset(dir, { allowTestFixture: true }).provenanceVerified, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('スモークCLI: DB未指定の --live は exit code 2 で即座に拒否し外部HTTPを1件も送らない', async () => {
  const stub = await track({ body: { choices: [{ message: { content: goodBodyForRegion('r1') } }] } })
  const scriptPath = fileURLToPath(new URL('../../../scripts/ocr-qa-08-smoke.ts', import.meta.url))
  const env = { ...process.env }
  delete env.SISO_QA08_DATABASE_URL
  delete env.SISO_DATABASE_URL
  const res = spawnSync(process.execPath, [scriptPath, '--kind', 'moonshot', '--live'], {
    env: {
      ...env,
      MOONSHOT_API_KEY: 'should-not-be-used-key',
      MOONSHOT_MODEL: 'model-x',
      MOONSHOT_BASE_URL: stub.baseUrl,
    },
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(res.status, 2, res.stderr + res.stdout)
  assert.equal(stub.state.requests.length, 0)
})
