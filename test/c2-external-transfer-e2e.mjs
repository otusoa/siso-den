// Phase C2 外部送信安全基盤：実 Nitro HTTP API + 実 Graphile/サービスWorker + ローカルstub + Playwright ブラウザの統合E2E。
// 実行ごとに専用の隔離DB・ロール・ストレージ・ポートを作成し、終了時に必ず削除する（製品DB・QA DBには一切触れない）。
// 通信先は 127.0.0.1 のローカルstubのみ。実Provider APIキー・実Provider通信は0。
// 実行: node --experimental-transform-types test/c2-external-transfer-e2e.mjs
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const serverRoot = join(repoRoot, 'apps', 'server')
const webRoot = join(repoRoot, 'apps', 'web')
const serverRequire = createRequire(join(serverRoot, 'package.json'))
const webRequire = createRequire(join(webRoot, 'package.json'))
const { Pool } = serverRequire('pg')
const { chromium } = webRequire('playwright-core')
const { drizzle } = await import(pathToFileURL(serverRequire.resolve('drizzle-orm/node-postgres')).href)
const { migrate } = await import(pathToFileURL(serverRequire.resolve('drizzle-orm/node-postgres/migrator')).href)
const { makeWorkerUtils } = serverRequire('graphile-worker')
const { createAuth } = await import(pathToFileURL(join(serverRoot, 'src/auth/auth.ts')).href)
const { processC2Run } = await import(pathToFileURL(join(serverRoot, 'src/c2/worker.ts')).href)
const { startC2LocalStub } = await import(pathToFileURL(join(serverRoot, 'src/c2/local-stub.ts')).href)
const { registerRightsRevision } = await import(pathToFileURL(join(serverRoot, 'src/c2/rights.ts')).href)
const { seedC2Fixture, makeTestProfileBody, permitRightsInput } = await import(pathToFileURL(join(serverRoot, 'tests-c2/helpers.mjs')).href)

const container = process.env.SISO_TEST_PG_CONTAINER ?? 'siso-den-product-db-postgres-1'
const pgHostPort = process.env.SISO_TEST_PG_PORT ?? '55433'
const stamp = Date.now().toString(36).toLowerCase().replace(/[^a-z0-9]/g, '')
const dbName = `siso_c2_e2e_${stamp}`
const roleName = `c2e_${stamp}`
const rolePassword = randomBytes(18).toString('hex')
const appRole = `c2a_${stamp}`
const appPassword = randomBytes(18).toString('hex')

function runPsql(database, sql) {
  execFileSync('docker', ['exec', container, 'psql', '-U', 'siso_admin', '-d', database, '-v', 'ON_ERROR_STOP=1', '-q', '-c', sql], { stdio: ['ignore', 'pipe', 'pipe'] })
}
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)) })
  })
}

let adminPool
let appPool
let viteProcess
let browser
let stub
let pageForDebug
let cleanedUp = false
const tempDirs = []
const results = []
const pass = (m) => { results.push(m); console.log('✔', m) }

async function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  await browser?.close().catch(() => {})
  await stub?.close().catch(() => {})
  if (viteProcess?.pid) {
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/PID', String(viteProcess.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
    } else viteProcess.kill('SIGKILL')
  }
  await appPool?.end().catch(() => {})
  await adminPool?.end().catch(() => {})
  try {
    await delay(500)
    runPsql('postgres', `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${dbName}' and pid <> pg_backend_pid()`)
    runPsql('postgres', `DROP DATABASE "${dbName}"`)
    runPsql('postgres', `REVOKE siso_app FROM ${appRole}`)
    runPsql('postgres', `DROP ROLE ${appRole}`)
    runPsql('postgres', `DROP ROLE ${roleName}`)
  } catch (e) {
    console.error('警告: 一時DB片付けの確認事項:', e instanceof Error ? e.message.slice(0, 200) : e)
  }
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {})
}
process.on('uncaughtException', error => { console.error(error); cleanup().finally(() => process.exit(1)) })
process.on('unhandledRejection', error => { console.error(error); cleanup().finally(() => process.exit(1)) })

try {
  runPsql('postgres', `CREATE DATABASE "${dbName}"`)
  runPsql('postgres', `CREATE ROLE ${roleName} LOGIN SUPERUSER PASSWORD '${rolePassword}'`)
  runPsql('postgres', `CREATE ROLE ${appRole} LOGIN PASSWORD '${appPassword}'`)
  const adminUrl = `postgresql://${roleName}:${rolePassword}@127.0.0.1:${pgHostPort}/${dbName}`
  adminPool = new Pool({ connectionString: adminUrl, max: 10 })
  await adminPool.query(`do $$ begin if not exists (select from pg_roles where rolname = 'siso_app') then create role siso_app nologin; end if; end $$`)
  await adminPool.query(`grant siso_app to ${appRole}`)
  await migrate(drizzle(adminPool), { migrationsFolder: join(serverRoot, 'src', 'db', 'migrations') })
  await adminPool.query(await readFile(join(serverRoot, 'src', 'db', 'c2-transfer.sql'), 'utf8'))
  await adminPool.query(await readFile(join(serverRoot, 'src', 'db', 'permissions.sql'), 'utf8'))
  const workerUtils = await makeWorkerUtils({ connectionString: adminUrl, schema: 'graphile_worker' })
  await workerUtils.migrate()
  await workerUtils.release()
  await adminPool.query(await readFile(join(serverRoot, 'src', 'db', 'register-ocr-job.sql'), 'utf8'))
  await adminPool.query(await readFile(join(serverRoot, 'src', 'db', 'register-c2-job.sql'), 'utf8'))
  pass('E0: 空の隔離DBへ 0000〜0003 マイグレーション・C2関数/トリガー・権限SQL・ジョブ登録SQLを順序適用できる')

  const appUrl = `postgresql://${appRole}:${appPassword}@127.0.0.1:${pgHostPort}/${dbName}?options=${encodeURIComponent('-c role=siso_app')}`
  appPool = new Pool({ connectionString: appUrl, max: 12 })

  stub = await startC2LocalStub()
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const storageRoot = await mkdtemp(join(tmpdir(), 'siso-c2-e2e-storage-'))
  tempDirs.push(storageRoot)
  const authSecret = 'c2-local-test-secret-0123456789abcdef'
  const c1BudgetId = (await adminPool.query(`insert into siso.budgets (label, limit_cents) values ('c1:evaluation:budget', 100) returning id`)).rows[0].id

  viteProcess = spawn(process.execPath, [
    join(webRoot, 'node_modules', 'vite', 'bin', 'vite.js'),
    '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--bypass-lock',
  ], {
    cwd: webRoot,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      USERPROFILE: process.env.USERPROFILE, NODE_ENV: 'development',
      SISO_DATABASE_URL: appUrl, SISO_AUTH_ORIGIN: origin, SISO_AUTH_SECRET: authSecret, SISO_STORAGE_ROOT: storageRoot,
      SISO_C1_EVALUATION_BUDGET_ID: c1BudgetId,
      SISO_C2_LOCAL_STUB_URL: stub.url,
      SISO_OCR_PYTHON: join(repoRoot, '.data', 'ocr-env', 'Scripts', 'python.exe'),
      SISO_EVALUATION_MOCK_ENABLED: 'true', SISO_EVALUATION_REAL_SEND_ENABLED: 'false', SISO_EVALUATION_PROVIDER: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let serverLog = ''
  viteProcess.stdout?.on('data', c => { serverLog = (serverLog + String(c)).slice(-16000) })
  viteProcess.stderr?.on('data', c => { serverLog = (serverLog + String(c)).slice(-16000) })
  for (let i = 0; i < 240; i++) {
    try { if ((await fetch(`${origin}/api/health`)).status === 200) break } catch {}
    if (i === 239) throw new Error(`隔離Nitroサーバー起動タイムアウト: ${serverLog.slice(-3000)}`)
    await delay(500)
  }
  pass('E1: C2を組み込んだ実 Nitro (Vite) サーバーが起動し /api/health が200を返す')

  const password = 'C2E2E-Local-Password-123'
  const auth = createAuth(drizzle(adminPool), { origin, secret: authSecret })
  const makeUserCookies = async (label, role) => {
    const email = `c2e2e-${label}-${stamp}@example.invalid`
    const u = (await auth.api.signUpEmail({ body: { name: label, email, password } })).user.id
    await adminPool.query(`update siso.auth_user set role=$2, email_verified=true where id=$1`, [u, role])
    const res = await auth.api.signInEmail({ body: { email, password }, asResponse: true })
    const cookies = (res.headers.getSetCookie?.() ?? []).map(line => {
      const pair = line.split(';')[0]; const eq = pair.indexOf('=')
      return { name: pair.slice(0, eq), value: pair.slice(eq + 1), url: origin, httpOnly: true }
    })
    const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ')
    return { id: u, cookies, cookieHeader }
  }
  const ownerUser = await makeUserCookies('owner', 'owner')
  const researcher = await makeUserCookies('researcher', 'researcher')

  const api = async (path, { method = 'GET', body, cookie } = {}) => {
    const res = await fetch(`${origin}${path}`, {
      method, redirect: 'manual',
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const json = await res.json().catch(() => null)
    return { status: res.status, json }
  }

  // 予算枠（C2専用ラベル1行）とテスト入力を作成
  const budgetId = (await adminPool.query(`insert into siso.budgets (label, limit_cents) values ('c2:transfer:budget', 100) returning id`)).rows[0].id
  const fx = await seedC2Fixture(adminPool, storageRoot, { visibility: 'researcher' })
  const profileKey = `pk-e2e-${stamp}`
  const profileBody = makeTestProfileBody(profileKey, { modelId: 'kimi-e2e-model' })
  profileBody.modelId = 'kimi-e2e-model'
  profileBody.expectedModelVersion = 'kimi-e2e-model-v1'

  // owner の管理API（未認証・研究者拒否、owner成功）
  assert.equal((await api('/api/provider-profiles', { method: 'POST', body: { body: profileBody } })).status, 401)
  assert.equal((await api('/api/provider-profiles', { method: 'POST', body: { body: profileBody }, cookie: researcher.cookieHeader })).status, 403)
  const profPost = await api('/api/provider-profiles', { method: 'POST', body: { body: profileBody }, cookie: ownerUser.cookieHeader })
  assert.equal(profPost.status, 201)
  assert.equal(profPost.json.profileKey, profileKey)
  assert.ok(!('secretRef' in profPost.json))
  const rightsPost = await api('/api/rights-revisions', {
    method: 'POST', body: permitRightsInput(fx.sourceId), cookie: ownerUser.cookieHeader,
  })
  assert.equal(rightsPost.status, 201)
  assert.equal(rightsPost.json.revisionNo, 1)
  assert.equal((await api('/api/rights-revisions', { method: 'POST', body: permitRightsInput(fx.sourceId), cookie: researcher.cookieHeader })).status, 403)
  pass('E2: Rights/Profile管理HTTP APIが owner 限定（未認証401・researcher403・owner201・secretRef非公開）として動作する')

  const previewBody = { inputVersion: 1, ocrRunId: fx.ocrRunId, altoArtifactId: fx.altoId, profileKey, purpose: 'ocr_evaluate', targets: [{ lineId: 'line_1', page: 1 }], display: 'markers', paddingX: 24, paddingY: 12 }

  // 未認証401・strict拒否400
  assert.equal((await api(`/api/sources/${fx.sourceId}/evaluation-previews`, { method: 'POST', body: previewBody })).status, 401)
  assert.equal((await api(`/api/sources/${fx.sourceId}/evaluation-previews`, { method: 'POST', body: { ...previewBody, imageBase64: 'Zm9v' }, cookie: researcher.cookieHeader })).status, 400)

  // Preview発行 → GET照合 → Confirm → 二重Confirm409 → GETで消費先Run照合
  const pv = await api(`/api/sources/${fx.sourceId}/evaluation-previews`, { method: 'POST', body: previewBody, cookie: researcher.cookieHeader })
  assert.equal(pv.status, 201)
  assert.match(pv.json.previewDigest, /^[0-9a-f]{64}$/)
  assert.ok(!JSON.stringify(pv.json).includes('imageBase64'))
  const pvGet0 = await api(`/api/evaluation-previews/${pv.json.previewId}`, { cookie: researcher.cookieHeader })
  assert.equal(pvGet0.status, 200)
  assert.equal(pvGet0.json.consumed, false)

  assert.equal((await api(`/api/evaluation-previews/${pv.json.previewId}/confirm`, { method: 'POST', body: { previewDigest: '0'.repeat(64), consentAccepted: true }, cookie: researcher.cookieHeader })).status, 409)
  assert.equal((await api(`/api/evaluation-previews/${pv.json.previewId}/confirm`, { method: 'POST', body: { previewDigest: pv.json.previewDigest, consentAccepted: false }, cookie: researcher.cookieHeader })).status, 400)

  const conf = await api(`/api/evaluation-previews/${pv.json.previewId}/confirm`, { method: 'POST', body: { previewDigest: pv.json.previewDigest, consentAccepted: true }, cookie: researcher.cookieHeader })
  assert.equal(conf.status, 201)
  const runId = conf.json.runId
  assert.equal((await api(`/api/evaluation-previews/${pv.json.previewId}/confirm`, { method: 'POST', body: { previewDigest: pv.json.previewDigest, consentAccepted: true }, cookie: researcher.cookieHeader })).status, 409)
  const pvGet1 = await api(`/api/evaluation-previews/${pv.json.previewId}`, { cookie: researcher.cookieHeader })
  assert.equal(pvGet1.json.consumed, true)
  assert.equal(pvGet1.json.consumedRunId, runId)
  pass('E3: 実HTTPで Preview発行201→取得200→Confirm201→二重Confirm409→GET照合で consumedRunId を取得できる（POST自動再送なし）')

  // C1境界の非回帰: C1の ?preview=true は200、C1専用予算未設定の通常POSTはC1のFail-Closed(503)を維持
  const c1Preview = await api(`/api/sources/${fx.sourceId}/evaluation-runs?preview=true`, {
    method: 'POST',
    body: { inputVersion: 1, ocrRunId: fx.ocrRunId, altoArtifactId: fx.altoId, targets: [{ lineId: 'line_1', page: 1 }], display: 'markers', paddingX: 24, paddingY: 12 },
    cookie: researcher.cookieHeader,
  })
  assert.equal(c1Preview.status, 200)
  assert.equal(c1Preview.json.regions.length, 1)
  const c1Start = await api(`/api/sources/${fx.sourceId}/evaluation-runs`, {
    method: 'POST',
    body: { inputVersion: 1, ocrRunId: fx.ocrRunId, altoArtifactId: fx.altoId, targets: [{ lineId: 'line_1', page: 1 }], display: 'markers', paddingX: 24, paddingY: 12 },
    cookie: researcher.cookieHeader,
  })
  assert.equal(c1Start.status, 201)
  assert.equal(c1Start.json.kind, 'ocr_evaluate')
  assert.notEqual(c1Start.json.id, runId)
  pass('E4: C1の ?preview=true と通常POSTは無変更で動作し（Run kind=ocr_evaluate）、C2の kind=ocr_ai_transfer と完全に分離されている')

  // C2 Workerを実行して成果確定後、公開API DTOの秘匿性と履歴・詳細の整合を検証
  const w = await processC2Run({ pool: appPool, runId, storageRoot, localStub: { host: '127.0.0.1', port: stub.port } })
  assert.equal(w.confirmedArtifact, true)
  assert.equal(stub.entries.length, 1)
  assert.ok(stub.entries.every(e => e.dummyBearerOnly))

  const evalDetail = await api(`/api/evaluations/runs/${runId}`, { cookie: researcher.cookieHeader })
  assert.equal(evalDetail.status, 200)
  assert.equal(evalDetail.json.run.kind, 'ocr_ai_transfer')
  assert.equal(evalDetail.json.run.status, 'succeeded')
  assert.equal(evalDetail.json.attempts.length, 1)
  assert.ok(!('result' in evalDetail.json.attempts[0]))
  const artifactId = evalDetail.json.evaluationArtifactIds[0]
  const artDetail = await api(`/api/evaluations/artifacts/${artifactId}`, { cookie: researcher.cookieHeader })
  assert.equal(artDetail.status, 200)
  assert.equal(artDetail.json.manifest.ocrRunId, fx.ocrRunId)
  assert.equal(artDetail.json.coverage.evaluated, 1)
  const genDetail = await api(`/api/runs/${runId}`, { cookie: researcher.cookieHeader })
  assert.equal(genDetail.status, 200)
  assert.equal(genDetail.json.attempts[0].result, null)
  const hist = await api(`/api/sources/${fx.sourceId}/evaluation-runs?version=1&ocrRunId=${fx.ocrRunId}&altoArtifactId=${fx.altoId}`, { cookie: researcher.cookieHeader })
  assert.equal(hist.status, 200)
  assert.ok(hist.json.runs.some(r => r.id === runId))
  pass('E5: C2 Runが既存の詳細・一般Run・評価履歴APIで参照可能になり、attempt.result 内部JSONは非公開を維持する')

  // ---- Playwright ブラウザE2E（外部通信をブラウザ層で遮断しつつ Preview→同意→Confirm→Run完了表示を検証） ----
  browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ channel: 'msedge', headless: true }))
  const context = await browser.newContext({ viewport: { width: 1360, height: 940 } })
  const externalAttempts = []
  await context.route('**/*', route => {
    const u = route.request().url()
    if (u.startsWith(origin) || u.startsWith('data:') || u.startsWith('blob:')) return route.continue()
    externalAttempts.push(u)
    return route.abort()
  })
  await context.addCookies(researcher.cookies)
  const page = await context.newPage()
  pageForDebug = page
  await page.goto(`${origin}/ocr-review?id=${fx.sourceId}`)
  const previewBtn = page.locator('[data-testid="c2-preview-button"]')
  await previewBtn.waitFor({ state: 'visible', timeout: 30_000 })
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="c2-profile-select"] option').length >= 1, undefined, { timeout: 30_000 })
  await page.locator('[data-testid="c2-profile-select"]').selectOption(profileKey)
  // ALTO行を選択して対象領域を確定する
  const lineSelect = page.locator('section[aria-label="OCR評価の開始"]').locator('select').first()
  await lineSelect.selectOption('line_1')
  await previewBtn.click()
  await page.locator('[data-testid="c2-preview-panel"]').waitFor({ state: 'visible', timeout: 45_000 })
  const panelText = await page.locator('[data-testid="c2-preview-panel"]').innerText()
  assert.ok(panelText.includes('moonshot-ai'))
  assert.ok(panelText.includes('見積 5 セント'))
  assert.ok(!panelText.includes('data:image'))

  await page.locator('[data-testid="c2-consent-checkbox"]').check()
  await page.locator('[data-testid="c2-confirm-button"]').click()
  await page.waitForURL(u => Boolean(new URL(u).searchParams.get('evaluation')), { timeout: 30_000 })
  const uiRunId = new URL(page.url()).searchParams.get('evaluation')
  assert.ok(uiRunId)
  // サーバー側でこのUI発行Runを処理し、ブラウザの既存ポーリングが「完了」へ更新されることを確認
  const w2 = await processC2Run({ pool: appPool, runId: uiRunId, storageRoot, localStub: { host: '127.0.0.1', port: stub.port } })
  assert.equal(w2.confirmedArtifact, true)
  await page.waitForFunction(() => document.querySelector('section[aria-label="評価の実行状態"]')?.textContent?.includes('完了'), undefined, { timeout: 30_000 })
  await page.screenshot({ path: join(repoRoot, '.data', 'c2-external-transfer-e2e.png'), fullPage: false })
  assert.equal(externalAttempts.length, 0)
  assert.equal(stub.entries.length, 2)
  pass('E6: Playwrightブラウザで Preview作成→表示確認→同意チェック→Confirm→既存ポーリングでRun「完了」まで一貫動作し、外部リクエスト0件')

  const summary = { ok: true, assertionsPassed: results.length, results, uiRunId, stubReceivedTotal: stub.entries.length, externalBrowserRequests: externalAttempts.length }
  writeFileSync(join(repoRoot, '.data', 'c2-e2e-result.json'), JSON.stringify(summary, null, 2))
  console.log(`\nC2 製品E2E: ${results.length}件すべて通過（実Provider通信0件）`)
} catch (error) {
  if (pageForDebug) {
    try { console.error('debug URL:', pageForDebug.url()); console.error('debug body:', (await pageForDebug.locator('body').innerText()).slice(0, 1500)) } catch {}
  }
  console.error(`✖ C2 製品E2E 失敗（隔離DB: ${dbName}）:`, error)
  process.exitCode = 1
} finally {
  await cleanup()
}
