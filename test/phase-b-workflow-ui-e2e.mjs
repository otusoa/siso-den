// Phase B（B-1 最新系列選択・B-2 挿入/置換と重複防止・B-3 連続確認と次の未確認所見・B-4 根拠補助）の実ブラウザE2E。
// 実行ごとに専用の隔離DB・ロール・ストレージ・ポートを作り、終了時に必ず削除する。
// 外部Provider送信・課金・OCR実行・評価Worker実行は行わない（評価成果は合成seedをDBへ直接挿入し、ブラウザの外部通信も遮断）。
// 実行: node --experimental-transform-types test/phase-b-workflow-ui-e2e.mjs
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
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
const { stageOriginal, publishOriginal, discardStagedOriginal } = await import(pathToFileURL(join(serverRoot, 'src/storage/originals.ts')).href)
const { createAuth } = await import(pathToFileURL(join(serverRoot, 'src/auth/auth.ts')).href)

const container = process.env.SISO_TEST_PG_CONTAINER ?? 'siso-den-product-db-postgres-1'
const pgHostPort = process.env.SISO_TEST_PG_PORT ?? '55433'
const stamp = Date.now().toString(36).toLowerCase().replace(/[^a-z0-9]/g, '')
const dbName = `siso_phase_b_${stamp}`
const roleName = `pb_${stamp}`
const rolePassword = randomBytes(18).toString('hex')
const appRole = `pb_app_${stamp}`
const appPassword = randomBytes(18).toString('hex')

const sha256 = buf => createHash('sha256').update(buf).digest('hex')

function makePng(width, height) {
  const table = new Uint32Array(256).map((_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc32 = (buf) => {
    let c = 0xffffffff
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const head = Buffer.concat([Buffer.from(type), data])
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(head))
    return Buffer.concat([len, head, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 2
  const raw = Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 200)])))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolvePort(port))
    })
  })
}

function runPsql(database, sql) {
  execFileSync('docker', ['exec', container, 'psql', '-U', 'siso_admin', '-d', database, '-v', 'ON_ERROR_STOP=1', '-q', '-c', sql], { stdio: ['ignore', 'pipe', 'pipe'] })
}

const adminUrl = `postgresql://${roleName}:${rolePassword}@127.0.0.1:${pgHostPort}/${dbName}`
const adminPool = new Pool({ connectionString: adminUrl, max: 8 })
const tempDirs = []
let viteProcess
let browser
let pageForDebug
let cleanedUp = false

const results = []
const pass = message => { results.push(message); console.log('✔', message) }

async function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  await browser?.close().catch(() => {})
  if (viteProcess?.pid) {
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/PID', String(viteProcess.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
    } else viteProcess.kill('SIGKILL')
  }
  await adminPool.end().catch(() => {})
  try {
    await delay(500)
    runPsql('postgres', `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${dbName}' and pid <> pg_backend_pid()`)
    runPsql('postgres', `DROP DATABASE "${dbName}"`)
    runPsql('postgres', `REVOKE siso_app FROM ${appRole}`)
    runPsql('postgres', `DROP ROLE ${appRole}`)
    runPsql('postgres', `DROP ROLE ${roleName}`)
  } catch (cleanupError) {
    console.error('警告: 一時DB・ロールの片付けで要確認のエラー:', cleanupError instanceof Error ? cleanupError.message.slice(0, 200) : cleanupError)
  }
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => {})
}
process.on('uncaughtException', error => { console.error(error); cleanup().finally(() => process.exit(1)) })
process.on('unhandledRejection', error => { console.error(error); cleanup().finally(() => process.exit(1)) })

try {
  runPsql('postgres', `CREATE DATABASE "${dbName}"`)
  runPsql('postgres', `CREATE ROLE ${roleName} LOGIN SUPERUSER PASSWORD '${rolePassword}'`)
  runPsql('postgres', `CREATE ROLE ${appRole} LOGIN PASSWORD '${appPassword}'`)
  await adminPool.query(`do $$ begin if not exists (select from pg_roles where rolname = 'siso_app') then create role siso_app nologin; end if; end $$`)
  await adminPool.query(`grant siso_app to ${appRole}`)
  await migrate(drizzle(adminPool), { migrationsFolder: join(serverRoot, 'src', 'db', 'migrations') })
  const workerUtils = await makeWorkerUtils({ connectionString: adminUrl, schema: 'graphile_worker' })
  await workerUtils.migrate()
  await workerUtils.release()
  await adminPool.query(await readFile(join(serverRoot, 'src', 'db', 'permissions.sql'), 'utf8'))
  await adminPool.query(await readFile(join(serverRoot, 'src', 'db', 'register-ocr-job.sql'), 'utf8'))

  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const storageRoot = await mkdtemp(join(tmpdir(), 'siso-phase-b-storage-'))
  tempDirs.push(storageRoot)
  const appUrl = `postgresql://${appRole}:${appPassword}@127.0.0.1:${pgHostPort}/${dbName}?options=${encodeURIComponent('-c role=siso_app')}`
  const authSecret = 'phase-b-local-test-secret-0123456789abcdef'

  viteProcess = spawn(process.execPath, [
    join(webRoot, 'node_modules', 'vite', 'bin', 'vite.js'),
    '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--bypass-lock',
  ], {
    cwd: webRoot,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      USERPROFILE: process.env.USERPROFILE,
      NODE_ENV: 'development',
      SISO_DATABASE_URL: appUrl,
      SISO_AUTH_ORIGIN: origin,
      SISO_AUTH_SECRET: authSecret,
      SISO_STORAGE_ROOT: storageRoot,
      SISO_OCR_PYTHON: join(repoRoot, '.data', 'ocr-env', 'Scripts', 'python.exe'),
      SISO_EVALUATION_MOCK_ENABLED: 'false',
      SISO_EVALUATION_REAL_SEND_ENABLED: 'false',
      SISO_EVALUATION_PROVIDER: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let serverLog = ''
  viteProcess.stdout?.on('data', chunk => { serverLog = (serverLog + String(chunk)).slice(-12000) })
  viteProcess.stderr?.on('data', chunk => { serverLog = (serverLog + String(chunk)).slice(-12000) })
  for (let i = 0; i < 240; i++) {
    try { if ((await fetch(`${origin}/api/health`)).status === 200) break } catch {}
    if (i === 239) throw new Error(`隔離サーバー起動待機タイムアウト: ${serverLog.slice(-2000)}`)
    await delay(500)
  }

  const password = 'PhaseB-Local-Password-123'
  const adminAuth = createAuth(drizzle(adminPool), { origin, secret: authSecret })
  const email = `pb-researcher-${stamp}@example.invalid`
  const signedUp = await adminAuth.api.signUpEmail({ body: { name: 'pb-researcher', email, password } })
  const userId = signedUp.user.id
  await adminPool.query("update siso.auth_user set role = 'researcher', email_verified = true where id = $1", [userId])
  const signIn = await adminAuth.api.signInEmail({ body: { email, password }, asResponse: true })
  const cookies = (signIn.headers.getSetCookie?.() ?? []).map(line => {
    const pair = line.split(';')[0]
    const eq = pair.indexOf('=')
    return { name: pair.slice(0, eq), value: pair.slice(eq + 1), url: origin, httpOnly: true }
  })
  assert.ok(cookies.length > 0)

  const pngBytes = makePng(400, 300)
  const sourceId = (await adminPool.query('insert into siso.sources (title, visibility, current_version) values ($1, $2, 1) returning id', [`Phase B検証史料-${stamp}`, 'member'])).rows[0].id
  await adminPool.query('insert into siso.source_revisions (source_id, version, body) values ($1, 1, $2)', [sourceId, '原文第1版'])
  const entry = await stageOriginal(storageRoot, pngBytes)
  await publishOriginal(storageRoot, entry)
  await discardStagedOriginal(storageRoot, entry)
  await adminPool.query('insert into siso.original_files (id, source_id, version, filename, size, sha256, mime_type) values ($1,$2,1,$3,$4,$5,$6)', [entry.id, sourceId, 'synthetic.png', entry.size, entry.sha256, 'image/png'])
  const budgetId = (await adminPool.query("insert into siso.budgets (label, limit_cents) values ('phase-b-seed', 100) returning id")).rows[0].id

  async function seedSeries(text, seqStart) {
    const ocrRunId = (await adminPool.query(
      "insert into siso.runs (kind, source_id, input_version, original_file_id, created_by, status, finalized_at) values ('ocr', $1, 1, $2, $3, 'succeeded', now()) returning id",
      [sourceId, entry.id, userId],
    )).rows[0].id
    const common = { engine: 'ndlocr-lite', engineVersion: '2.0.0', device: 'cpu', inputOriginalFileId: entry.id, inputSha256: entry.sha256 }
    const altoXml = `<alto>${text}</alto>`
    const rawXml = '<raw/>'
    const altoBody = {
      ...common, format: 'alto-4.4', schemaVersion: '4.4', coordinateBasis: 'rendered_page_pixels',
      pages: [{ page: 1, xml: altoXml, sha256: sha256(Buffer.from(altoXml)), width: 400, height: 300, vertical: false, renderScale: 1, lineCount: 1, text }],
    }
    const inserted = await adminPool.query(
      'insert into siso.artifacts (source_id, output_version, seq, run_id, kind, body) values ($1,1,$2,$4,\'ocr_alto\',$5::jsonb), ($1,1,$3,$4,\'ocr_raw\',$6::jsonb) returning id, kind',
      [sourceId, seqStart, seqStart + 1, ocrRunId, JSON.stringify(altoBody), JSON.stringify({ ...common, pages: [{ page: 1, xml: rawXml, sha256: sha256(Buffer.from(rawXml)) }] })],
    )
    const altoRow = inserted.rows.find(r => r.kind === 'ocr_alto')
    const rawRow = inserted.rows.find(r => r.kind === 'ocr_raw')
    return { ocrRunId, rawId: rawRow.id, altoId: altoRow.id, rawSha: sha256(Buffer.from(JSON.stringify({ ...common, pages: [{ page: 1, xml: rawXml, sha256: sha256(Buffer.from(rawXml)) }] }))), altoSha: sha256(Buffer.from(JSON.stringify(altoBody))), text }
  }

  const seriesOld = await seedSeries('古い系列の本文', 1)
  const seriesNew = await seedSeries('最新系列の本文を校訂する', 5)

  // 非モック（promptVersion・model とも非モック）の評価を3所見で用意し、転記と連続確認を検証する
  const candidate = '邊'
  const promptVersion = 'ocr-qa-image-v2+json-array-v1'
  const rectFor = n => [20, 20 + n * 60, 100, 40]
  const regionsMeta = [0, 1, 2].map(n => ({
    id: `r${n + 1}`, page: 1, lineId: `l${n + 1}`, altoBox: rectFor(n), rect: rectFor(n),
    text: seriesNew.text.slice(0, 4), textSha256: sha256(Buffer.from(seriesNew.text.slice(0, 4))), imageSha256: entry.sha256,
    imageWidth: 400, imageHeight: 300, cropOrigin: [0, 0], cropSize: [200, 100], gutter: 0, pageFromImageOffset: [0, 0], cropTargetRect: rectFor(n),
  }))
  const manifest = {
    manifestVersion: 1, promptVersion, sourceId, inputVersion: 1, originalFileId: entry.id,
    originalSha256: entry.sha256, ocrRunId: seriesNew.ocrRunId, rawArtifactId: seriesNew.rawId,
    rawBodySha256: seriesNew.rawSha, altoArtifactId: seriesNew.altoId, altoBodySha256: seriesNew.altoSha,
    budgetId, display: 'markers', paddingX: 24, paddingY: 12, coordinateBasis: 'rendered_page_pixels',
    pages: [{ page: 1, width: 400, height: 300, pageSizePoints: [400, 300], rotation: 0, renderScale: 1, effectiveDpi: 72 }],
    payloadHash: sha256(Buffer.from(promptVersion)), regions: regionsMeta,
  }
  const evalRunId = (await adminPool.query(
    "insert into siso.runs (kind, source_id, input_version, original_file_id, budget_id, created_by, status, finalized_at) values ('ocr_evaluate', $1, 1, $2, $3, $4, 'succeeded', now()) returning id",
    [sourceId, entry.id, budgetId, userId],
  )).rows[0].id
  await adminPool.query("insert into siso.attempts (run_id, seq, provider, outcome, result, cost_cents) values ($1, 1, 'openai-compatible', 'succeeded', '{\"modelId\":\"test-external-model\"}', 0)", [evalRunId])
  const evalBody = {
    manifest, coordinateBasis: 'rendered_page_pixels',
    coverage: { targeted: 3, evaluated: 3, unreadable: 0, notRun: 0, invalid: 0 },
    regions: [1, 2, 3].map(n => ({
      regionId: `r${n}`, state: 'evaluated',
      findings: [{ id: `f${n}`, kind: 'issue', issue: 'substitution', evidence: `AI所見${n}`, rect: rectFor(n - 1), candidates: [candidate] }],
    })),
  }
  const evalArtifactId = (await adminPool.query(
    "insert into siso.artifacts (source_id, output_version, seq, run_id, kind, body) values ($1, 1, 20, $2, 'ocr_evaluation', $3::jsonb) returning id",
    [sourceId, evalRunId, JSON.stringify(evalBody)],
  )).rows[0].id

  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
  await context.route('**/*', route => {
    const url = route.request().url()
    if (url.startsWith(origin) || url.startsWith('data:') || url.startsWith('blob:')) return route.continue()
    return route.abort()
  })
  await context.addCookies(cookies)
  const page = await context.newPage()
  pageForDebug = page
  const editorText = () => page.locator('.ocr-editor-content .ProseMirror').evaluate(el => el.textContent ?? '')
  const waitEditorText = expected => page.waitForFunction(
    value => document.querySelector('.ocr-editor-content .ProseMirror')?.textContent === value, expected, { timeout: 30_000 },
  )
  const fetchReviews = async () => {
    const res = await context.request.get(`${origin}/api/evaluations/artifacts/${evalArtifactId}?sourceId=${sourceId}&version=1&ocrRunId=${seriesNew.ocrRunId}&altoArtifactId=${seriesNew.altoId}`)
    assert.equal(res.status(), 200)
    return (await res.json()).reviews
  }

  // ---- B-1: 未指定URLは最新系列へ replace、明示URLはそのまま尊重 ----
  await page.goto(`${origin}/ocr-review?id=${sourceId}`)
  await page.waitForFunction(aid => location.search.includes(aid), `artifact=${seriesNew.altoId}`, { timeout: 20_000 })
  await waitEditorText(seriesNew.text)
  assert.ok((await page.locator('[data-testid="active-series-summary"]').innerText()).includes('選択中のOCR系列'))
  pass('B-1: artifact 未指定では最古でなく最新のOCR系列が初期選択され、系列表示も出る')

  await page.goto(`${origin}/ocr-review?id=${sourceId}&artifact=${seriesOld.altoId}`)
  await waitEditorText(seriesOld.text)
  assert.ok(page.url().includes(`artifact=${seriesOld.altoId}`))
  pass('B-1: URLで明示された古い系列は自動で最新へ上書きせず尊重する')

  await page.goto(`${origin}/ocr-review?id=${sourceId}&artifact=${seriesNew.altoId}`)
  await waitEditorText(seriesNew.text)
  await page.locator('[data-testid="candidate-transfer-0"]').waitFor({ state: 'visible' })

  // ---- B-2: 空選択への挿入と重複挿入の防止、選択範囲の置換 ----
  const setCursorRange = (start, end) => page.evaluate(([s, e]) => {
    const root = document.querySelector('.ProseMirror')
    const textNode = root.querySelector('p')?.firstChild ?? root.firstChild
    const range = document.createRange()
    range.setStart(textNode, s)
    range.setEnd(textNode, e)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
  }, [start, end])

  await page.locator('.ocr-editor-content .ProseMirror').focus()
  await setCursorRange(0, 0)
  await delay(300)
  assert.ok((await page.locator('[data-testid="transfer-target-label"]').innerText()).includes('挿入'))
  await page.locator('[data-testid="candidate-transfer-0"]').click()
  await waitEditorText(`${candidate}${seriesNew.text}`)
  assert.ok((await page.locator('.save-status').filter({ hasText: '読み候補を校訂欄に転記しました。' }).first().innerText()).includes('（挿入：カーソル位置）'))

  // カーソルを動かさず同じ候補をもう一度押すと重複挿入で止まる
  await page.locator('[data-testid="candidate-transfer-0"]').click()
  await delay(300)
  assert.equal(await editorText(), `${candidate}${seriesNew.text}`, '空選択での2回目の押下で重複挿入されない')
  assert.ok((await page.locator('.transfer-target + .save-status').innerText()).includes('重複挿入'))
  pass('B-2: 空選択（カーソル）への転記は挿入と明示され、直後の重複挿入が防止される')

  // 先頭の「辺邊」ではなく挿入された1文字を含む範囲を選んで置換する（選択は置換対象であればよい）
  await page.locator('.ocr-editor-content .ProseMirror').focus()
  await setCursorRange(1, 3)
  await delay(300)
  assert.ok((await page.locator('[data-testid="transfer-target-label"]').innerText()).includes('置換'))
  await page.locator('[data-testid="candidate-transfer-0"]').click()
  // 1..3 番目（最初の1文字「邊」の次にある「最新」）を置換するので、残るのは元の文字列の先頭2文字以降
  await waitEditorText(`${candidate}${candidate}${seriesNew.text.slice(2)}`)
  assert.ok((await page.locator('.transfer-target + .save-status').innerText()).includes('（置換：選択範囲）'))
  pass('B-2: 範囲選択時の転記は置換として区別され、選択範囲だけが差し替わる')

  // ---- B-3 / B-4: 確認（採用）して次へ・根拠の定型文編集・却下して次へ・未確認移動のみ ----
  const detailHeading = page.locator('.finding-detail h3')
  await page.locator('.findings > ul button').nth(0).click()
  await page.locator('[data-testid="confirm-next-button"]').click()
  // 1件目が確認済みになり、選択中の所見が2件目（インデックス1）へ進む
  await page.waitForFunction(() => {
    const buttons = Array.from(document.querySelectorAll('.findings > ul button'))
    return buttons.findIndex(b => b.getAttribute('aria-pressed') === 'true') === 1
      && buttons[0]?.textContent?.includes('確認済み')
  }, undefined, { timeout: 20_000 })
  assert.equal(await detailHeading.count(), 1)
  assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'SELECT', '記録後のフォーカスは判断セレクトへ移る')
  let reviews = await fetchReviews()
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0].judgment, 'confirmed')
  assert.ok(reviews[0].evidence.length > 0, '空欄でも既定の根拠文が記録される')
  pass('B-3/B-4: 「確認（採用）して次へ」は既定根拠で confirmed を記録し、次の未確認所見とフォーカスへ進む')

  // 2件目は定型文を入れて研究者が編集してから「却下して次へ」
  await page.getByRole('button', { name: '却下の定型文を入力' }).click()
  const evidenceArea = page.locator('.finding-detail fieldset textarea')
  assert.notEqual(await evidenceArea.inputValue(), '')
  await evidenceArea.fill('研究者が原典の字幅を確認して記入した却下理由')
  await page.locator('[data-testid="dismiss-next-button"]').click()
  await page.waitForFunction(() => {
    const buttons = Array.from(document.querySelectorAll('.findings > ul button'))
    const active = buttons.find(b => b.getAttribute('aria-pressed') === 'true')
    return buttons.filter(b => b.textContent?.includes('未確認')).length === 1 && active === buttons[2]
  }, undefined, { timeout: 20_000 })
  reviews = await fetchReviews()
  assert.equal(reviews.length, 2)
  assert.equal(reviews.at(-1).judgment, 'dismissed')
  assert.equal(reviews.at(-1).evidence, '研究者が原典の字幅を確認して記入した却下理由')
  pass('B-3/B-4: 編集した定型文を「却下して次へ」で記録でき、残りの未確認所見へ進む')

  // 残りの未確認は現在の所見自身だけ → 記録せず移動ボタンは他へ飛ばず、POSTも増やさない
  await page.locator('[data-testid="next-unreviewed-button"]').click()
  await delay(300)
  assert.equal((await fetchReviews()).length, 2)
  assert.ok((await page.locator('p[role="status"]').filter({ hasText: '未確認のものはありません' }).count()) >= 1)
  pass('B-3: 「次の未確認所見へ（記録せず移動）」は確認記録を自動POSTせず、他に未確認がなければ現在位置を保つ')

  console.log(`\nPhase B UI E2E: ${results.length}件すべて通過（隔離DB: ${dbName}）`)
} catch (error) {
  if (pageForDebug) {
    try {
      console.error('debug URL:', pageForDebug.url())
      console.error('debug body:', (await pageForDebug.locator('body').innerText()).slice(0, 1500))
    } catch {}
  }
  console.error(`✖ Phase B UI E2E 失敗（隔離DB: ${dbName}）:`, error)
  process.exitCode = 1
} finally {
  await cleanup()
}
