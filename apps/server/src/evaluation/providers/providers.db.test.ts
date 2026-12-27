import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Pool } from 'pg'
import { EVALUATION_PROMPT_VERSION, finalizePayloadHash, sha256Hex } from '../manifest.ts'
import { createEvaluationTask } from '../../worker/evaluation-task.ts'
import { createBudgetLedger } from './budget-ledger.ts'
import { createProviderEvaluationBoundary } from './bridge.ts'
import { createOpenAICompatibleAdapter } from './openai-compatible.ts'
import { loadLabeledSyntheticDataset, runComparison } from './comparison.ts'
import type { ProviderKind } from './types.ts'
import type { ProviderSettings } from './config.ts'

const adminUrl = process.env.SISO_QA08_DB_URL
const PNG_1PX_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG_1PX_BYTES = Buffer.from(PNG_1PX_B64, 'base64')

// DB名とホスト名を検査し、開発DBや製品DBでの誤実行を防ぐ（スキーマを再作成するため）
const safeDb = (() => {
  if (!adminUrl) return null
  try {
    const u = new URL(adminUrl)
    const dbName = u.pathname.replace(/^\//, '')
    const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
    return local && dbName.startsWith('siso_qa08') && !u.search ? adminUrl : null
  } catch { return null }
})()

type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; delayMs?: number; destroy?: boolean }

async function startProgrammableServer(handler: (rawBody: string) => Reply) {
  const state = { count: 0, bodies: [] as string[], closed: false }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', c => { raw += c })
    req.on('end', () => {
      state.count += 1
      state.bodies.push(raw)
      const r = handler(raw)
      const send = () => {
        if (state.closed) return
        if (r.destroy) { res.socket?.destroy(); return }
        res.writeHead(r.status ?? 200, { 'Content-Type': 'application/json', ...(r.headers ?? {}) })
        res.end(JSON.stringify(r.body ?? {}))
      }
      if (r.delayMs) setTimeout(send, r.delayMs)
      else send()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    state,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: async () => {
      state.closed = true
      server.closeAllConnections?.()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

test('OCR-QA-08 DB結合: 制限ロール・実予算テーブル・実HTTPアダプターのTask経路と比較ランナー', { skip: !safeDb, timeout: 180_000 }, async (t) => {
  const adminPool = new Pool({ connectionString: safeDb!, max: 8 })
  const restrictedUrl = `${safeDb}?options=${encodeURIComponent('-c role=siso_app')}`
  const appPool = new Pool({ connectionString: restrictedUrl, max: 8 })
  const servers: (() => Promise<void>)[] = []
  const tempDirs: string[] = []

  t.after(async () => {
    for (const s of servers) await s()
    for (const d of tempDirs) rmSync(d, { recursive: true, force: true })
    await appPool.end()
    await adminPool.end()
  })

  await adminPool.query('drop schema if exists siso cascade')
  await adminPool.query('drop schema if exists drizzle cascade')
  await adminPool.query('do $$ begin if not exists (select from pg_roles where rolname = \'siso_app\') then create role siso_app nologin; end if; end $$')
  await migrate(drizzle(adminPool), { migrationsFolder: fileURLToPath(new URL('../../db/migrations', import.meta.url)) })
  await adminPool.query(await readFile(fileURLToPath(new URL('../../db/permissions.sql', import.meta.url)), 'utf8'))

  const { rows: [who] } = await appPool.query('select current_user as u')
  assert.equal(who.u, 'siso_app') // Task業務SQLは制限ロール siso_app で実行される

  await adminPool.query(
    "insert into siso.auth_user (id, name, email, email_verified, role, stopped, created_at, updated_at) values ('user-qa08', 'QA08 Researcher', 'qa08@example.invalid', true, 'researcher', false, now(), now())",
  )

  // 一意制約（source_id・version・seq）に触れないよう、Runごとに専用の合成史料・版・OCR成果を作る
  const makeEvalRun = async () => {
    const sourceId = (await adminPool.query("insert into siso.sources (title, visibility) values ('合成史料-QA08', 'researcher') returning id")).rows[0].id as number
    await adminPool.query('insert into siso.source_revisions (source_id, version, body) values ($1, 1, $2)', [sourceId, 'synthetic'])
    const originalFileId = randomUUID()
    const rawArtifactId = randomUUID()
    const altoArtifactId = randomUUID()
    const originalContentSha = sha256Hex(`${randomUUID()}:synthetic-original`)
    await adminPool.query(
      "insert into siso.original_files (id, source_id, version, filename, size, sha256, mime_type) values ($1,$2,1,'synth.pdf',$3,$4,'application/pdf')",
      [originalFileId, sourceId, 12345, originalContentSha],
    )
    const ocrRunId = (await adminPool.query(
      "insert into siso.runs (kind, source_id, input_version, original_file_id, status, created_by) values ('ocr',$1,1,$2,'succeeded','user-qa08') returning id",
      [sourceId, originalFileId],
    )).rows[0].id as string
    await adminPool.query(
      "insert into siso.artifacts (id, run_id, source_id, output_version, seq, kind, body, adopted) values ($1,$2,$3,1,1,'ocr_raw','{\"pages\":[]}'::jsonb,false), ($4,$2,$3,1,2,'ocr_alto','{\"alto\":1}'::jsonb,false)",
      [rawArtifactId, ocrRunId, sourceId, altoArtifactId],
    )
    const { rows: bodies } = await adminPool.query('select id, body::text as t from siso.artifacts where id in ($1, $2)', [rawArtifactId, altoArtifactId])
    const rawText = bodies.find(b => b.id === rawArtifactId).t as string
    const altoText = bodies.find(b => b.id === altoArtifactId).t as string
    const runBudgetId = (await adminPool.query("insert into siso.budgets (label, limit_cents) values ('qa08-run-own', 100000) returning id")).rows[0].id as string

    const regions = [
      { id: 'r1', page: 1, lineId: 'line_1', rect: [0, 0, 40, 20] as [number, number, number, number], text: '潮の香り', textSha256: sha256Hex('潮の香り'), imageBase64: PNG_1PX_B64, imageSha256: sha256Hex(PNG_1PX_BYTES), imageWidth: 1, imageHeight: 1, cropOrigin: [0, 0] as [number, number], cropSize: [40, 20] as [number, number], gutter: 10, pageFromImageOffset: [0, 0] as [number, number], cropTargetRect: [0, 0, 40, 20] as [number, number, number, number] },
      { id: 'r2', page: 1, lineId: 'line_2', rect: [50, 0, 40, 20] as [number, number, number, number], text: '森の泉', textSha256: sha256Hex('森の泉'), imageBase64: PNG_1PX_B64, imageSha256: sha256Hex(PNG_1PX_BYTES), imageWidth: 1, imageHeight: 1, cropOrigin: [0, 0] as [number, number], cropSize: [40, 20] as [number, number], gutter: 10, pageFromImageOffset: [0, 0] as [number, number], cropTargetRect: [50, 0, 40, 20] as [number, number, number, number] },
    ]
    const manifest = finalizePayloadHash({
      manifestVersion: 1, promptVersion: EVALUATION_PROMPT_VERSION, sourceId, inputVersion: 1,
      originalFileId, originalSha256: originalContentSha, ocrRunId, rawArtifactId, rawBodySha256: sha256Hex(rawText),
      altoArtifactId, altoBodySha256: sha256Hex(altoText), budgetId: runBudgetId,
      display: 'markers', paddingX: 10, paddingY: 10, coordinateBasis: 'rendered_page_pixels',
      pages: [{ page: 1, width: 100, height: 100, pageSizePoints: [100, 100], rotation: 0, renderScale: 1, effectiveDpi: 72 }],
      regions,
    })
    const runId = (await adminPool.query(
      "insert into siso.runs (kind, source_id, input_version, original_file_id, budget_id, status, created_by, result) values ('ocr_evaluate',$1,1,$2,$3,'pending','user-qa08',$4) returning id",
      [sourceId, originalFileId, runBudgetId, JSON.stringify(manifest)],
    )).rows[0].id as string
    return { runId, manifest, sourceId }
  }

  const runState = async (runId: string) => {
    const { rows: [run] } = await adminPool.query('select status, result from siso.runs where id=$1', [runId])
    const { rows: attempts } = await adminPool.query('select id, outcome, usage_units, cost_cents, result from siso.attempts where run_id=$1 order by seq', [runId])
    const { rows: artifacts } = await adminPool.query("select body from siso.artifacts where run_id=$1 and kind='ocr_evaluation'", [runId])
    return { run, attempts, artifacts }
  }

  let seqLabel = 0
  const makeBoundaryFor = (opts: {
    kind?: ProviderKind; baseUrl: string; timeoutMs?: number; globalLimit?: number; providerLimit?: number; maxRequest?: number; maxRequests?: number
    estimateCents?: number; apiKey?: string | null; allowedSourceIds?: number[]; realSendEnabled?: boolean
  }) => {
    seqLabel += 1
    const kind = opts.kind ?? 'moonshot'
    const unique = `qa08-b-${seqLabel}`
    const modelId = `model-${unique}`
    const budgetConfig = {
      globalLimitCents: opts.globalLimit ?? 1000,
      providerLimitCents: opts.providerLimit ?? 1000,
      maxRequestCents: opts.maxRequest ?? 100,
      maxRequests: opts.maxRequests ?? 100,
    }
    const globalLabel = `qa08:test:${unique}:global`
    const providerLabel = `qa08:test:${unique}:provider`
    const ledger = createBudgetLedger({ kind, config: budgetConfig, globalLabel, providerLabel })
    const settings: ProviderSettings = {
      kind, apiKey: opts.apiKey === undefined ? `test-secret-${kind}` : (opts.apiKey ?? undefined),
      modelId, baseUrl: opts.baseUrl, timeoutMs: opts.timeoutMs ?? 5000, maxOutputTokens: 256,
      useOpenCode: true, useOpenCodeTokenHelper: false, openCodeHelperPath: '',
    }
    const adapter = createOpenAICompatibleAdapter(kind, settings)
    const boundary = createProviderEvaluationBoundary({
      adapter, settings,
      budgetHooks: {
        providerKey: adapter.id, config: budgetConfig,
        reserveInTx: ledger.reserveInTx, settleInTx: ledger.settleInTx,
      },
      maxRequestCents: budgetConfig.maxRequestCents,
      realSendEnabled: opts.realSendEnabled ?? true,
      allowedSourceIds: opts.allowedSourceIds,
      allowAllSourcesForTest: opts.allowedSourceIds === undefined,
    })
    const taskMock = opts.estimateCents !== undefined ? { ...boundary, estimateCostCents: () => opts.estimateCents! } : boundary
    const budgetRows = async () => {
      const { rows } = await adminPool.query('select label, limit_cents, reserved_cents, used_cents from siso.budgets where label in ($1, $2)', [globalLabel, providerLabel])
      return rows
    }
    return { boundary: taskMock, budgetConfig, budgetRows, globalLabel, providerLabel, modelId, settings }
  }

  const okReply = (costUsd = 0.005) => ({
    headers: { 'x-opencode-log-id': 'log-db-1' },
    body: {
      id: 'chatcmpl-db-1',
      choices: [{ message: { content: JSON.stringify([
        { regionId: 'r1', state: 'evaluated', findings: [{ id: 'f1', kind: 'no_issue', evidence: '画像と一致する' }] },
        { regionId: 'r2', state: 'evaluated', findings: [{ id: 'f2', kind: 'issue', issue: 'substitution', evidence: '字形が異なる' }] },
      ]) } }],
      usage: { prompt_tokens: 700, completion_tokens: 100, total_tokens: 800, cost: costUsd, opencode: { billing_source: 'balance' } },
    },
  })

  const runTask = (mock: Parameters<typeof createEvaluationTask>[0]['mock'], runId: string, signal = new AbortController().signal) =>
    createEvaluationTask({ pool: appPool, mock })({ runId }, { abortSignal: signal } as never)

  await t.test('正常系E2E（siso_app）: 送信前記録→HTTP→実費精算→Zod検証済みArtifact→来歴のみAttempt保存', async () => {
    const stub = await startProgrammableServer(() => okReply(0.005))
    servers.push(stub.close)
    const b = makeBoundaryFor({ baseUrl: stub.baseUrl })
    const { runId } = await makeEvalRun()
    await runTask(b.boundary, runId)
    const st = await runState(runId)
    assert.equal(st.run.status, 'succeeded')
    assert.equal(st.artifacts.length, 1)
    assert.equal(st.attempts.length, 1)
    assert.equal(st.attempts[0].outcome, 'settled')
    assert.equal(st.attempts[0].usage_units, 800)
    // $0.005 = 0.5セントを切り上げて1セント精算（実費USDはresult内に正確に保持）
    assert.equal(st.attempts[0].cost_cents, 1)
    const meta = JSON.parse(st.attempts[0].result)
    assert.equal(meta.costUsd, 0.005)
    assert.equal(meta.requestId, 'log-db-1')
    assert.equal(meta.requestBodySha256, sha256Hex(stub.state.bodies[0]))
    assert.equal(meta.modelId, b.modelId)
    assert.ok(meta.payloadHash)
    assert.ok(!st.attempts[0].result.includes('iVBOR'))
    assert.ok(!JSON.stringify(st.artifacts[0].body).includes('imageBase64'))
    assert.ok(!st.attempts[0].result.includes('test-secret-moonshot'))
    assert.equal(stub.state.count, 1)
    const budgets = await b.budgetRows()
    assert.equal(budgets.length, 2)
    for (const r of budgets) { assert.equal(r.used_cents, 1); assert.equal(r.reserved_cents, 0) }
  })

  await t.test('AI-H送信許諾拒否（許可ソース外・realSend無効）: HTTP 0・予約0・Attempt 0', async () => {
    const stub = await startProgrammableServer(() => okReply())
    servers.push(stub.close)
    for (const opts of [{ allowedSourceIds: [99999] }, { realSendEnabled: false }]) {
      const b = makeBoundaryFor({ baseUrl: stub.baseUrl, ...opts })
      const { runId } = await makeEvalRun()
      await runTask(b.boundary, runId)
      const st = await runState(runId)
      assert.equal(st.run.status, 'failed')
      assert.equal(st.run.result, 'transfer_denied')
      assert.equal(st.artifacts.length, 0)
      assert.equal(st.attempts.length, 0)
      for (const r of await b.budgetRows()) { assert.equal(r.used_cents, 0); assert.equal(r.reserved_cents, 0) }
    }
    assert.equal(stub.state.count, 0)
  })

  await t.test('APIキー未設定: HTTP 0・成果0・予約全額返却でRun失敗', async () => {
    const stub = await startProgrammableServer(() => okReply())
    servers.push(stub.close)
    const b = makeBoundaryFor({ baseUrl: stub.baseUrl, apiKey: null, estimateCents: 5 })
    const { runId } = await makeEvalRun()
    await runTask(b.boundary, runId)
    const st = await runState(runId)
    assert.equal(st.run.status, 'failed')
    assert.equal(st.run.result, 'invalid_config')
    assert.equal(st.artifacts.length, 0)
    for (const r of await b.budgetRows()) { assert.equal(r.used_cents, 0); assert.equal(r.reserved_cents, 0) }
    assert.equal(stub.state.count, 0)
  })

  await t.test('事前拒否のエラー群（401・404・画像非対応400・429）: 課金0・自動再送0・予約返却', async () => {
    for (const [status, body, expectedCode] of [
      [401, { error: { message: 'bad key' } }, 'auth_failed'],
      [404, { error: { message: 'no model' } }, 'model_not_found'],
      [400, { error: { message: 'image input not supported by vision layer' } }, 'invalid_image'],
      [429, { error: { message: 'rate limit' } }, 'rate_limited'],
    ] as const) {
      const stub = await startProgrammableServer(() => ({ status, body }))
      servers.push(stub.close)
      const b = makeBoundaryFor({ baseUrl: stub.baseUrl, estimateCents: 7 })
      const { runId } = await makeEvalRun()
      await runTask(b.boundary, runId)
      const st = await runState(runId)
      assert.equal(st.run.status, 'failed')
      assert.equal(st.run.result, expectedCode)
      assert.equal(st.artifacts.length, 0)
      for (const r of await b.budgetRows()) { assert.equal(r.used_cents, 0); assert.equal(r.reserved_cents, 0) }
      assert.equal(stub.state.count, 1)
    }
  })

  await t.test('不正JSONの応答: 領域がすべて invalid_response であり正常評価として確定しない', async () => {
    const stub = await startProgrammableServer(() => ({
      headers: { 'x-opencode-log-id': 'log-bad-json' },
      body: { choices: [{ message: { content: '申し訳ありませんが読めません' } }], usage: { prompt_tokens: 300, completion_tokens: 10, total_tokens: 310, cost: 0.001, opencode: { billing_source: 'balance' } } },
    }))
    servers.push(stub.close)
    const b = makeBoundaryFor({ baseUrl: stub.baseUrl, estimateCents: 5 })
    const { runId } = await makeEvalRun()
    await runTask(b.boundary, runId)
    const st = await runState(runId)
    assert.equal(st.run.status, 'succeeded') // 既存Artifact契約（QA-07）を維持し、評価結果を全領域 invalid_response とする
    assert.equal(st.artifacts.length, 1)
    const body = st.artifacts[0].body
    assert.equal(body.coverage.invalid, 2)
    assert.equal(body.coverage.evaluated, 0)
    assert.ok(body.regions.every((r: { state: string }) => r.state === 'invalid_response'))
  })

  await t.test('タイムアウト・結果不明(切断)・Usage欠落: 成果0・予約額を保守消費・再投入で再送0', async () => {
    const cases: { reply: Reply; code: string; timeoutMs?: number }[] = [
      { reply: { delayMs: 300, body: {} }, code: 'timeout', timeoutMs: 50 },
      { reply: { destroy: true }, code: 'network_error' },
      { reply: { body: { choices: [{ message: { content: '[]' } }] } }, code: 'usage_missing' },
    ]
    for (const c of cases) {
      const stub = await startProgrammableServer(() => c.reply)
      servers.push(stub.close)
      const b = makeBoundaryFor({ baseUrl: stub.baseUrl, estimateCents: 6, timeoutMs: c.timeoutMs })
      const { runId } = await makeEvalRun()
      await runTask(b.boundary, runId)
      const st = await runState(runId)
      assert.equal(st.run.status, 'failed')
      assert.equal(st.run.result, c.code)
      assert.equal(st.artifacts.length, 0)
      for (const r of await b.budgetRows()) { assert.equal(r.used_cents, 6); assert.equal(r.reserved_cents, 0) }
      assert.equal(st.attempts[0].outcome === 'failed' || st.attempts[0].outcome === 'unknown', true)
      const httpBefore = stub.state.count
      // 再試行・再投入をシミュレート: 前回のsend_pendingがあってもreconcileのみを行いHTTPを再送しない
      await runTask(b.boundary, runId)
      assert.equal(stub.state.count, httpBefore)
    }
  })

  await t.test('予算上限（全体・Provider別・1回上限・回数上限）と並行予約の原子性', async () => {
    const stub = await startProgrammableServer(() => ({ ...okReply(0.01), delayMs: 100 }))
    servers.push(stub.close)
    const gSmall = makeBoundaryFor({ baseUrl: stub.baseUrl, globalLimit: 6, estimateCents: 10 })
    const r1 = (await makeEvalRun()).runId
    await runTask(gSmall.boundary, r1)
    assert.equal((await runState(r1)).run.result, 'budget_denied')
    assert.equal(stub.state.count, 0)

    const pSmall = makeBoundaryFor({ baseUrl: stub.baseUrl, providerLimit: 6, estimateCents: 10 })
    const r2 = (await makeEvalRun()).runId
    await runTask(pSmall.boundary, r2)
    assert.equal((await runState(r2)).run.result, 'budget_denied')
    assert.equal(stub.state.count, 0)

    const reqCap = makeBoundaryFor({ baseUrl: stub.baseUrl, maxRequest: 4, estimateCents: 10 })
    const r3 = (await makeEvalRun()).runId
    await runTask(reqCap.boundary, r3)
    assert.equal((await runState(r3)).run.result, 'request_cap_exceeded')
    assert.equal(stub.state.count, 0)

    const countCap = makeBoundaryFor({ baseUrl: stub.baseUrl, maxRequests: 1, estimateCents: 5 })
    const r4 = (await makeEvalRun()).runId
    const r5 = (await makeEvalRun()).runId
    await runTask(countCap.boundary, r4)
    await runTask(countCap.boundary, r5)
    assert.equal((await runState(r4)).run.status, 'succeeded')
    assert.equal((await runState(r5)).run.result, 'run_count_exceeded')
    assert.equal(stub.state.count, 1)

    const conc = makeBoundaryFor({ baseUrl: stub.baseUrl, globalLimit: 5, providerLimit: 5, estimateCents: 5 })
    const beforeHttp = stub.state.count
    const c1 = (await makeEvalRun()).runId
    const c2 = (await makeEvalRun()).runId
    await Promise.all([runTask(conc.boundary, c1), runTask(conc.boundary, c2)])
    const cs = await Promise.all([runState(c1), runState(c2)])
    assert.equal(stub.state.count - beforeHttp, 1)
    assert.deepEqual(cs.map(s => s.run.status).sort(), ['failed', 'succeeded'])
    for (const r of await conc.budgetRows()) {
      assert.ok(r.used_cents + r.reserved_cents <= r.limit_cents)
      assert.equal(r.reserved_cents, 0)
    }
  })

  await t.test('キャンセル: 外部Abortでsend_pendingが残った後の再開は照合のみで再送0・予約保守精算', async () => {
    const stub = await startProgrammableServer(() => ({ ...okReply(), delayMs: 300 }))
    servers.push(stub.close)
    const b = makeBoundaryFor({ baseUrl: stub.baseUrl, estimateCents: 4 })
    const { runId } = await makeEvalRun()
    const controller = new AbortController()
    const p = runTask(b.boundary, runId, controller.signal)
    // HTTPリクエストがスタブサーバーへ到着してからAbortする（DB予約Tx中の中断ではなく送信中の中断を再現）
    for (let i = 0; i < 400 && stub.state.count === 0; i++) {
      await new Promise(r => setTimeout(r, 5))
    }
    controller.abort()
    await assert.rejects(async () => { await p })

    const pendingState = await runState(runId)
    assert.equal(pendingState.attempts.length, 1)
    assert.equal(pendingState.attempts[0].outcome, 'send_pending')
    for (const r of await b.budgetRows()) { assert.equal(r.reserved_cents, 4); assert.equal(r.used_cents, 0) }
    const httpSoFar = stub.state.count

    await runTask(b.boundary, runId)
    assert.equal(stub.state.count, httpSoFar)
    const afterState = await runState(runId)
    assert.equal(afterState.run.status, 'failed')
    assert.equal(afterState.run.result, 'transfer_lost')
    assert.equal(afterState.attempts[0].outcome, 'lost')
    assert.equal(afterState.artifacts.length, 0)
    for (const r of await b.budgetRows()) { assert.equal(r.reserved_cents, 0); assert.equal(r.used_cents, 4) }
  })

  await t.test('送信直前の許諾失効でHTTP 0・予約返却', async () => {
    const stub = await startProgrammableServer(() => okReply())
    servers.push(stub.close)
    const b = makeBoundaryFor({ baseUrl: stub.baseUrl, estimateCents: 5 })
    const baseMaySend = b.boundary.maySend
    let maySendCalls = 0
    b.boundary.maySend = async (req) => {
      maySendCalls += 1
      if (maySendCalls === 1) return baseMaySend(req)
      return false
    }
    const { runId } = await makeEvalRun()
    await runTask(b.boundary, runId)
    const st = await runState(runId)
    assert.equal(st.run.status, 'failed')
    assert.equal(st.run.result, 'transfer_denied')
    assert.equal(st.artifacts.length, 0)
    assert.equal(stub.state.count, 0)
    for (const r of await b.budgetRows()) { assert.equal(r.used_cents, 0); assert.equal(r.reserved_cents, 0) }
  })

  await t.test('マルチモデル比較ランナー: 同一入力・Zod契約適合率・実費合計・DB予算台帳・正解なし実史料との分離', async () => {
    const fixtureDir = mkdtempSync(join(tmpdir(), 'ocr-qa-08-fixture-'))
    tempDirs.push(fixtureDir)
    writeFileSync(join(fixtureDir, 'review-1.png'), PNG_1PX_BYTES)
    const req = {
      promptVersion: 'ocr-qa-image-v2',
      prompt: '青枠の本文とOCR文字列を比較し、各領域について id, status, evidence をJSON配列で返してください。',
      dataset: 'qa-test-mini',
      regions: [
        { id: 'P1-1', page: 1, line: 'line_1', box: [0, 0, 10, 10], ocr: '正しい' },
        { id: 'P1-2', page: 1, line: 'line_2', box: [10, 0, 10, 10], ocr: '不足' },
        { id: 'P1-3', page: 1, line: 'line_3', box: [20, 0, 10, 10], ocr: '潮しお' },
      ],
    }
    writeFileSync(join(fixtureDir, 'request.json'), JSON.stringify(req))
    writeFileSync(join(fixtureDir, 'structure.json'), JSON.stringify({
      expectedStatuses: { 'P1-1': 'clear', 'P1-2': 'missing', 'P1-3': 'annotation' },
    }))
    const manifestObj: Record<string, string> = {}
    for (const name of ['request.json', 'structure.json', 'review-1.png']) {
      manifestObj[name] = createHash('sha256').update(readFileSync(join(fixtureDir, name))).digest('hex')
    }
    writeFileSync(join(fixtureDir, 'manifest.json'), JSON.stringify(manifestObj))

    const qa04Dir = fileURLToPath(new URL('../../../../../.data/ocr-qa-04', import.meta.url))
    if (existsSync(qa04Dir)) {
      const qa04 = loadLabeledSyntheticDataset(qa04Dir)
      assert.equal(qa04.regionIds.length, 12)
      assert.equal(qa04.datasetName, 'qa-04')
    }

    const dataset = loadLabeledSyntheticDataset(fixtureDir, { allowTestFixture: true })
    const perfectJson = JSON.stringify([
      { id: 'P1-1', status: 'clear', evidence: '一致' },
      { id: 'P1-2', status: 'missing', evidence: '画像に字がない', reading: '正しい' },
      { id: 'P1-3', status: 'annotation', evidence: 'ルビが混入', reading: '潮' },
    ])
    const invalidJson = JSON.stringify([
      { id: 'P1-1', status: 'clear', evidence: '一致', reading: 'まちがい' },
      { id: 'P1-2', status: 'clear', evidence: 'x' },
      { id: 'P1-3', status: 'clear', evidence: 'y' },
    ])
    const missJson = JSON.stringify([
      { id: 'P1-1', status: 'clear', evidence: '一致' },
      { id: 'P1-2', status: 'clear', evidence: '読める' },
      { id: 'P1-3', status: 'clear', evidence: '読める' },
    ])
    const stub = await startProgrammableServer((raw) => {
      const model = JSON.parse(raw).model as string
      const content = model.includes('model-a') ? perfectJson : model.includes('model-b') ? invalidJson : missJson
      const price = model.includes('model-a') ? 0.01 : 0.02
      return { body: { choices: [{ message: { content } }], usage: { prompt_tokens: 500, completion_tokens: 100, total_tokens: 600, cost: price, opencode: { billing_source: 'balance' } } } }
    })
    servers.push(stub.close)

    const targets: Parameters<typeof runComparison>[0]['targets'] = (['model-a', 'model-b', 'model-c'] as const).map((modelId, i) => {
      const kind = (['moonshot', 'qwen', 'gemini'] as const)[i]
      const settings: ProviderSettings = {
        kind, apiKey: 'test-key', modelId, baseUrl: stub.baseUrl, timeoutMs: 5000, maxOutputTokens: 1024,
        useOpenCode: true, useOpenCodeTokenHelper: false, openCodeHelperPath: '',
      }
      return { kind, settings, adapter: createOpenAICompatibleAdapter(kind, settings) }
    })

    const report = await runComparison({
      pool: adminPool, targets, datasets: [dataset], trials: 1, allowLive: true, allowTestDatasets: true,
      budget: { globalLimitCents: 500, providerLimitCents: { moonshot: 100, qwen: 100, gemini: 100 }, maxRequestCents: 100, maxRequests: 20 },
    })
    assert.equal(report.labeledSynthetic.trials.length, 3)
    assert.equal(stub.state.count, 3)
    const summaries = report.labeledSynthetic.modelSummaries
    const a = summaries.find(s => s.modelKey.endsWith('@model-a'))!
    const b = summaries.find(s => s.modelKey.endsWith('@model-b'))!
    const c = summaries.find(s => s.modelKey.endsWith('@model-c'))!
    assert.equal(a.jsonContractPassRate, 1)
    assert.equal(a.averageDetectionRate, 1)
    assert.equal(a.totalAnnotationExact, 1)
    assert.equal(b.jsonContractPassRate, 0) // clear+reading をZodで拒否し正常評価に計上しない
    assert.equal(c.averageDetectionRate, 0)
    assert.equal(report.labeledSynthetic.trials[0].requestPayloadSha256.length, 64)
    assert.equal(report.unlabeledReal.trials.length, 0)

    const sumCharged = report.labeledSynthetic.trials.reduce((s, t) => s + t.chargedCents, 0)
    assert.equal(sumCharged, 5)
    const { rows: [gb] } = await adminPool.query("select used_cents, reserved_cents from siso.budgets where label = 'qa08:budget:global'")
    assert.equal(gb.used_cents, sumCharged)
    assert.equal(gb.reserved_cents, 0)

    const tinyReport = await runComparison({
      pool: adminPool, targets: targets.slice(0, 1), datasets: [dataset], trials: 1, allowLive: true, allowTestDatasets: true,
      budget: { globalLimitCents: 1, providerLimitCents: { moonshot: 100, qwen: 0, gemini: 0 }, maxRequestCents: 100, maxRequests: 20 },
    })
    assert.equal(tinyReport.labeledSynthetic.trials[0].skipped, true)
    assert.equal(stub.state.count, 3)
  })

  await t.test('レビュー回帰: 予算0・ゼロ見積はFail-Closedで拒否し、HTTPも送らない', async () => {
    const stub = await startProgrammableServer(() => okReply())
    servers.push(stub.close)
    for (const opts of [{ globalLimit: 0, providerLimit: 0, maxRequest: 0, estimateCents: 0 }, { globalLimit: 0, estimateCents: 5 }]) {
      const b = makeBoundaryFor({ baseUrl: stub.baseUrl, ...opts })
      const { runId } = await makeEvalRun()
      await runTask(b.boundary, runId)
      const st = await runState(runId)
      assert.equal(st.run.status, 'failed')
      assert.equal(st.run.result, 'budget_denied')
      assert.equal(st.artifacts.length, 0)
      for (const r of await b.budgetRows()) { assert.equal(r.used_cents, 0); assert.equal(r.reserved_cents, 0) }
    }
    assert.equal(stub.state.count, 0)
  })

  await t.test('レビュー回帰: 実費が予約額・1回上限を超えると実費だけ精算して異常終了し、成果0・以後の予約も停止する', async () => {
    const stub = await startProgrammableServer(() => okReply(0.5)) // $0.50 = 50セントの高額応答
    servers.push(stub.close)
    const b = makeBoundaryFor({ baseUrl: stub.baseUrl, estimateCents: 5, maxRequest: 20, globalLimit: 50, providerLimit: 50 })
    const { runId } = await makeEvalRun()
    await runTask(b.boundary, runId)
    const st = await runState(runId)
    assert.equal(st.run.status, 'failed')
    assert.equal(st.run.result, 'request_cost_exceeded')
    assert.equal(st.artifacts.length, 0)
    for (const r of await b.budgetRows()) { assert.equal(r.used_cents, 50); assert.equal(r.reserved_cents, 0) }

    // 次のRunは残額0のため送信前に予算拒否される（上限超過後も消費を続けない）
    const second = (await makeEvalRun()).runId
    await runTask(b.boundary, second)
    assert.equal((await runState(second)).run.result, 'budget_denied')
    assert.equal(stub.state.count, 1)
  })

  await t.test('レビュー回帰: 送信中の史料取消・権限剥奪が競合しても実費だけ精算し成果を確定しない', async () => {
    const stub = await startProgrammableServer(() => ({ ...okReply(0.01), delayMs: 120 }))
    servers.push(stub.close)
    const b1 = makeBoundaryFor({ baseUrl: stub.baseUrl, estimateCents: 5 })
    const run1 = (await makeEvalRun()).runId
    const p1 = runTask(b1.boundary, run1)
    while (stub.state.count < 1) await new Promise(r => setTimeout(r, 5))
    await adminPool.query("update siso.runs set status = 'cancelled' where id = $1", [run1])
    await p1
    const st1 = await runState(run1)
    assert.equal(st1.run.status, 'cancelled')
    assert.equal(st1.artifacts.length, 0)
    assert.ok(st1.attempts[0].outcome === 'settled') // 実費は精算される
    for (const r of await b1.budgetRows()) { assert.equal(r.used_cents, 1); assert.equal(r.reserved_cents, 0) }

    const b2 = makeBoundaryFor({ baseUrl: stub.baseUrl, estimateCents: 5 })
    const run2 = (await makeEvalRun()).runId
    const beforeHttp = stub.state.count
    const p2 = runTask(b2.boundary, run2)
    while (stub.state.count < beforeHttp + 1) await new Promise(r => setTimeout(r, 5))
    await adminPool.query("update siso.auth_user set stopped = true where id = 'user-qa08'")
    await p2
    await adminPool.query("update siso.auth_user set stopped = false where id = 'user-qa08'")
    const st2 = await runState(run2)
    assert.equal(st2.run.status, 'failed')
    assert.equal(st2.run.result, 'permission_revoked')
    assert.equal(st2.artifacts.length, 0)
  })

  await t.test('レビュー回帰: 予約時と異なるモデルIDでの再開でも send_pending の予約が滞留せずHTTP再送0で回収される', async () => {
    const stubA = await startProgrammableServer(() => okReply())
    const stubB = await startProgrammableServer(() => okReply())
    servers.push(stubA.close, stubB.close)
    const b1 = makeBoundaryFor({ baseUrl: stubA.baseUrl, estimateCents: 5 })
    const b2 = makeBoundaryFor({ baseUrl: stubB.baseUrl, estimateCents: 5 }) // modelIdもbudgetラベルも別
    const { runId } = await makeEvalRun()

    // b1名義の send_pending Attempt と予約残高を手作りしてプロセス停止からの復旧を再現
    await adminPool.query(
      "insert into siso.attempts (id, run_id, seq, provider, outcome, result, cost_cents) values ($1,$2,1,$3,'send_pending',$4,5)",
      [randomUUID(), runId, `${b1.boundary.id}@${b1.boundary.version}`, JSON.stringify({ rightsVersion: 'old' })],
    )
    await adminPool.query("update siso.runs set status = 'running' where id = $1", [runId])
    const c1 = await adminPool.connect()
    try { await c1.query('begin'); await (await import('./budget-ledger.ts')).createBudgetLedger({ kind: 'moonshot', config: b1.budgetConfig, globalLabel: b1.globalLabel, providerLabel: b1.providerLabel }).reserveInTx(c1, 5); await c1.query('commit') } finally { c1.release() }

    await runTask(b2.boundary, runId) // 現在のWorker設定はb2で prior.provider（b1）と不一致
    const st = await runState(runId)
    assert.equal(st.run.status, 'failed')
    assert.equal(st.run.result, 'transfer_lost')
    assert.equal(st.attempts[0].outcome, 'lost')
    assert.equal(st.artifacts.length, 0)
    assert.equal(stubB.state.count, 0) // 別モデルのAdapterは一切呼ばれない
    assert.equal(stubA.state.count, 0)
  })

  await t.test('レビュー回帰: 送信前のAbort（予約コミット後・dispatch前）は未送信なので予約を全額返却する', async () => {
    const stub = await startProgrammableServer(() => okReply())
    servers.push(stub.close)
    const b = makeBoundaryFor({ baseUrl: stub.baseUrl, estimateCents: 5 })
    const controller = new AbortController()
    const baseMaySend = b.boundary.maySend
    let calls = 0
    b.boundary.maySend = async (req) => {
      calls += 1
      if (calls === 2) controller.abort() // 予約Tx内の初回許諾が済み、送信前再確認の直後にWorker停止
      return baseMaySend(req)
    }
    const { runId } = await makeEvalRun()
    await runTask(b.boundary, runId, controller.signal)
    const st = await runState(runId)
    assert.equal(st.run.status, 'cancelled')
    assert.equal(st.artifacts.length, 0)
    assert.equal(st.attempts[0].outcome, 'send_denied')
    for (const r of await b.budgetRows()) { assert.equal(r.used_cents, 0); assert.equal(r.reserved_cents, 0) }
    assert.equal(stub.state.count, 0)
  })

  await t.test('レビュー回帰: 実行回数上限は複数の予算台帳インスタンス間でDBカウンタにより共有される', async () => {
    const sharedGlobal = 'qa08:test:shared-count:global'
    const sharedProvider = 'qa08:test:shared-count:provider'
    const cfg = { globalLimitCents: 1000, providerLimitCents: 1000, maxRequestCents: 10, maxRequests: 1 }
    const l1 = createBudgetLedger({ kind: 'moonshot', config: cfg, globalLabel: sharedGlobal, providerLabel: sharedProvider })
    const l2 = createBudgetLedger({ kind: 'qwen', config: cfg, globalLabel: sharedGlobal, providerLabel: sharedProvider })
    const [r1, r2] = await Promise.all([
      l1.runWithReservation(adminPool, 5, async () => ({ chargedCents: 1, value: 'a' })),
      l2.runWithReservation(adminPool, 5, async () => ({ chargedCents: 1, value: 'b' })),
    ])
    assert.equal([r1.reserved, r2.reserved].sort().join(','), 'false,true')
    const failedSide = r1.reserved ? r2 : r1
    assert.equal(!failedSide.reserved && failedSide.code === 'run_count_exceeded', true)
  })
})
