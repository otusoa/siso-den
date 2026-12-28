// OCR校訂ワークフロー Phase A（A-1/A-2/A-3）の実ブラウザE2E検証。
// - 既存DBを一切破壊せず、実行ごとに新規の隔離DBとストレージとポートを作る（docker exec経由でDBとロールを作成）。
// - ローカルモックも無効化し、外部Provider送信・課金・OCR実行・評価Worker実行は一切行わない（評価Artifactは合成seedを直接DBへ挿入）。
// - Playwrightの context.route でも localhost 以外への全リクエストを遮断する。
// 実行: node --experimental-transform-types test/phase-a-safety-ui-e2e.mjs
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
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
const stamp = Date.now().toString(36).toLowerCase().replace(/[^a-z0-9]/g, '')
const dbName = `siso_phase_a_${stamp}`
const roleName = `pa_${stamp}`
const rolePassword = randomBytes(18).toString('hex')
const appRole = `pa_app_${stamp}`
const appPassword = randomBytes(18).toString('hex')

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

// 小さな合成PNG（400x300・単色）を外部ライブラリなしで作る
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
  const row = Buffer.alloc(1 + width * 3, 245)
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ])
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      srv.close(() => resolvePort(addr.port))
    })
  })
}

function runPsql(database, sql) {
  execFileSync('docker', ['exec', container, 'psql', '-U', 'siso_admin', '-d', database, '-v', 'ON_ERROR_STOP=1', '-q', '-c', sql], { stdio: ['ignore', 'pipe', 'pipe'] })
}

const adminUrl = `postgresql://${roleName}:${rolePassword}@127.0.0.1:55433/${dbName}`
const adminPool = new Pool({ connectionString: adminUrl, max: 8 })
const tempDirs = []
let viteProcess
let browser
let pageForDebug

const results = []
const pass = (message) => { results.push(message); console.log('✔', message) }

let cleanedUp = false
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
  // この実行で一意に作成した専用DB・専用ロールだけを片付ける（他のDB・ロールには触れない）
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
// 非同期例外で中断しても自分が作った一時DB・ロールを残さないための保険
process.on('uncaughtException', (error) => {
  console.error('予期しない非同期例外:', error)
  cleanup().finally(() => process.exit(1))
})
process.on('unhandledRejection', (error) => {
  console.error('未処理のPromise拒否:', error)
  cleanup().finally(() => process.exit(1))
})

try {
  // 新規DB・ロールのみを作成する（既存DBのDROPや上書きは一切行わない）
  runPsql('postgres', `CREATE DATABASE "${dbName}"`)
  runPsql('postgres', `CREATE ROLE ${roleName} LOGIN SUPERUSER PASSWORD '${rolePassword}'`)
  runPsql('postgres', `CREATE ROLE ${appRole} LOGIN PASSWORD '${appPassword}'`)

  await adminPool.query(`do $$ begin if not exists (select from pg_roles where rolname = 'siso_app') then create role siso_app nologin; end if; end $$`)
  await adminPool.query(`grant siso_app to ${appRole}`)
  await migrate(drizzle(adminPool), { migrationsFolder: join(serverRoot, 'src', 'db', 'migrations') })
  const workerUtils = await makeWorkerUtils({ connectionString: adminUrl, schema: 'graphile_worker' })
  await workerUtils.migrate()
  await workerUtils.release()
  await adminPool.query(await (await import('node:fs/promises')).readFile(join(serverRoot, 'src', 'db', 'permissions.sql'), 'utf8'))
  await adminPool.query(await (await import('node:fs/promises')).readFile(join(serverRoot, 'src', 'db', 'register-ocr-job.sql'), 'utf8'))

  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const storageRoot = await mkdtemp(join(tmpdir(), 'siso-phase-a-storage-'))
  tempDirs.push(storageRoot)
  const appUrl = `postgresql://${appRole}:${appPassword}@127.0.0.1:55433/${dbName}?options=${encodeURIComponent('-c role=siso_app')}`
  const authSecret = 'phase-a-local-test-secret-0123456789abcdef'

  // .env は一切読ませず、外部Providerを無効化した最小環境変数のみを渡して起動する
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
    try {
      const res = await fetch(`${origin}/api/health`)
      if (res.status === 200) break
    } catch {}
    if (i === 239) throw new Error(`隔離サーバー起動待機タイムアウト: ${serverLog.slice(-2000)}`)
    await delay(500)
  }

  // テスト用の利用者をサーバー側APIで作成し、Cookieでログインする（パスワードはログに出さない）
  const password = 'PhaseA-Local-Password-123'
  const adminAuth = createAuth(drizzle(adminPool), { origin, secret: authSecret })
  const email = `pa-researcher-${stamp}@example.invalid`
  const signedUp = await adminAuth.api.signUpEmail({ body: { name: 'pa-researcher', email, password } })
  const userId = signedUp.user.id
  await adminPool.query("update siso.auth_user set role = 'researcher', email_verified = true where id = $1", [userId])
  const signIn = await adminAuth.api.signInEmail({ body: { email, password }, asResponse: true })
  assert.equal(signIn.status, 200)
  const cookies = (signIn.headers.getSetCookie?.() ?? []).map(line => {
    const pair = line.split(';')[0]
    const eq = pair.indexOf('=')
    return { name: pair.slice(0, eq), value: pair.slice(eq + 1), url: origin, httpOnly: true }
  })
  assert.ok(cookies.length > 0, 'セッションCookieが発行されていること')

  // 合成史料・2つのOCR系列（両方とも校訂履歴なし＝baseVersionIdがnull）・評価Artifactを直接DBへ用意する
  const pngBytes = makePng(400, 300)
  const sourceId = (await adminPool.query('insert into siso.sources (title, visibility, current_version) values ($1, $2, 1) returning id', [`Phase A検証史料-${stamp}`, 'member'])).rows[0].id
  await adminPool.query('insert into siso.source_revisions (source_id, version, body) values ($1, 1, $2)', [sourceId, '原文第1版'])
  const entry = await stageOriginal(storageRoot, pngBytes)
  await publishOriginal(storageRoot, entry)
  await discardStagedOriginal(storageRoot, entry)
  await adminPool.query('insert into siso.original_files (id, source_id, version, filename, size, sha256, mime_type) values ($1,$2,1,$3,$4,$5,$6)', [entry.id, sourceId, 'synthetic.png', entry.size, entry.sha256, 'image/png'])
  const budgetId = (await adminPool.query("insert into siso.budgets (label, limit_cents) values ('phase-a-seed', 100) returning id")).rows[0].id

  async function seedSeries(text, seqStart) {
    const ocrRunId = (await adminPool.query(
      "insert into siso.runs (kind, source_id, input_version, original_file_id, created_by, status, finalized_at) values ('ocr', $1, 1, $2, $3, 'succeeded', now()) returning id",
      [sourceId, entry.id, userId],
    )).rows[0].id
    const common = { engine: 'ndlocr-lite', engineVersion: '2.0.0', device: 'cpu', inputOriginalFileId: entry.id, inputSha256: entry.sha256 }
    const rawXml = '<raw/>'
    const altoXml = `<alto>${text}</alto>`
    const rawBody = { ...common, pages: [{ page: 1, xml: rawXml, sha256: sha256(Buffer.from(rawXml)) }] }
    const altoBody = {
      ...common, format: 'alto-4.4', schemaVersion: '4.4', coordinateBasis: 'rendered_page_pixels',
      pages: [{ page: 1, xml: altoXml, sha256: sha256(Buffer.from(altoXml)), width: 400, height: 300, vertical: false, renderScale: 1, lineCount: 1, text }],
    }
    const inserted = await adminPool.query(
      'insert into siso.artifacts (source_id, output_version, seq, run_id, kind, body) values ($1,1,$2,$4,\'ocr_raw\',$5::jsonb), ($1,1,$3,$4,\'ocr_alto\',$6::jsonb) returning id, kind',
      [sourceId, seqStart, seqStart + 1, ocrRunId, JSON.stringify(rawBody), JSON.stringify(altoBody)],
    )
    const rawId = inserted.rows.find(r => r.kind === 'ocr_raw').id
    const altoId = inserted.rows.find(r => r.kind === 'ocr_alto').id
    return { ocrRunId, rawId, altoId, rawSha: sha256(Buffer.from(JSON.stringify(rawBody))), altoSha: sha256(Buffer.from(JSON.stringify(altoBody))), text }
  }

  const seriesA = await seedSeries('川邊の夕暮れを眺める', 1)
  const seriesB = await seedSeries('古國の地図を広げる', 3)
  assert.notEqual(seriesA.altoId, seriesB.altoId)

  function manifestFor(series, promptVersion) {
    const rect = [20, 20, 100, 40]
    return {
      manifestVersion: 1, promptVersion, sourceId, inputVersion: 1, originalFileId: entry.id,
      originalSha256: entry.sha256, ocrRunId: series.ocrRunId, rawArtifactId: series.rawId,
      rawBodySha256: series.rawSha, altoArtifactId: series.altoId, altoBodySha256: series.altoSha,
      budgetId, display: 'markers', paddingX: 24, paddingY: 12, coordinateBasis: 'rendered_page_pixels',
      pages: [{ page: 1, width: 400, height: 300, pageSizePoints: [400, 300], rotation: 0, renderScale: 1, effectiveDpi: 72 }],
      payloadHash: sha256(Buffer.from(promptVersion)),
      regions: [
        { id: 'r1', page: 1, lineId: 'l1', altoBox: rect, rect, text: series.text, textSha256: sha256(Buffer.from(series.text)), imageSha256: entry.sha256, imageWidth: 400, imageHeight: 300, cropOrigin: [0, 0], cropSize: [200, 100], gutter: 0, pageFromImageOffset: [0, 0], cropTargetRect: rect },
        { id: 'r2', page: 1, lineId: 'l2', altoBox: [20, 80, 100, 40], rect: [20, 80, 100, 40], text: '別の行', textSha256: sha256(Buffer.from('別の行')), imageSha256: entry.sha256, imageWidth: 400, imageHeight: 300, cropOrigin: [0, 0], cropSize: [200, 100], gutter: 0, pageFromImageOffset: [0, 0], cropTargetRect: [20, 80, 100, 40] },
      ],
    }
  }

  async function seedEvaluation({ series, promptVersion, provider, attemptResult, createdAtOffsetSql, seq, candidate, evidencePrefix }) {
    const manifest = manifestFor(series, promptVersion)
    const runId = (await adminPool.query(
      `insert into siso.runs (kind, source_id, input_version, original_file_id, budget_id, created_by, status, finalized_at, created_at)
       values ('ocr_evaluate', $1, 1, $2, $3, $4, 'succeeded', now(), ${createdAtOffsetSql}) returning id`,
      [sourceId, entry.id, budgetId, userId],
    )).rows[0].id
    await adminPool.query('insert into siso.attempts (run_id, seq, provider, outcome, result, cost_cents) values ($1, 1, $2, $3, $4, 0)', [runId, provider, 'succeeded', attemptResult])
    const regionsBody = [
      { regionId: 'r1', state: 'evaluated', findings: [{ id: 'f1', kind: 'issue', issue: 'substitution', evidence: `${evidencePrefix}1`, rect: [20, 20, 100, 40], candidates: [candidate] }] },
      { regionId: 'r2', state: 'evaluated', findings: [{ id: 'f2', kind: 'issue', issue: 'substitution', evidence: `${evidencePrefix}2`, rect: [20, 80, 100, 40], candidates: [candidate] }] },
    ]
    const body = {
      manifest, coordinateBasis: 'rendered_page_pixels',
      coverage: { targeted: 2, evaluated: 2, unreadable: 0, notRun: 0, invalid: 0 },
      regions: regionsBody,
    }
    await adminPool.query(
      "insert into siso.artifacts (source_id, output_version, seq, run_id, kind, body) values ($1, 1, $2, $3, 'ocr_evaluation', $4::jsonb)",
      [sourceId, seq, runId, JSON.stringify(body)],
    )
    return runId
  }

  // 既定選択される最新がモック（候補を持たせて転記ブロックを検証）、10分前の1件が非モック相当の検証用Run
  const mockRunId = await seedEvaluation({
    series: seriesA, promptVersion: 'qa07-product-mock-v1', provider: 'local-evaluation-mock@v1',
    attemptResult: '{"rightsVersion":"local-mock-v1"}', createdAtOffsetSql: 'now()', seq: 10, candidate: '邊', evidencePrefix: 'モック所見',
  })
  const externalRunId = await seedEvaluation({
    series: seriesA, promptVersion: 'ocr-qa-image-v2+json-array-v1', provider: 'openai-compatible',
    attemptResult: '{"modelId":"test-external-model"}', createdAtOffsetSql: "now() - interval '10 minutes'", seq: 11, candidate: '辺', evidencePrefix: '非モック所見',
  })

  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
  // localhost（起動した検証サーバー）以外への通信をブラウザ層でも全て遮断する
  await context.route('**/*', (route) => {
    const url = route.request().url()
    if (url.startsWith(origin) || url.startsWith('data:') || url.startsWith('blob:')) return route.continue()
    return route.abort()
  })
  await context.addCookies(cookies)
  const page = await context.newPage()
  pageForDebug = page
  let reviewPostCount = 0
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/evaluations\/artifacts\/.+\/reviews$/.test(req.url())) reviewPostCount++
  })

  const editorText = () => page.locator('.ocr-editor-content .ProseMirror').evaluate(el => el.textContent ?? '')
  const fillEditor = async (text) => {
    await page.locator('.ocr-editor-content .ProseMirror').fill(text)
    await page.waitForFunction(() => document.querySelector('.status-text')?.textContent?.includes('未保存の変更'))
  }
  const waitEditorReady = async (expectedIncludes) => {
    await page.waitForSelector('#edit-heading')
    await page.waitForFunction((expected) => document.querySelector('.ocr-editor-content .ProseMirror')?.textContent?.includes(expected), expectedIncludes, { timeout: 30_000 })
  }
  const saveEditor = async () => {
    await page.locator('[data-testid="save-button"]').click()
    await page.waitForFunction(() => {
      const btn = document.querySelector('[data-testid="save-button"]')
      const editorEl = document.querySelector('.ocr-editor-content .ProseMirror')
      return document.querySelector('.status-text')?.textContent?.includes('保存済みの状態です')
        && btn?.textContent?.trim() === '保存する'
        && editorEl?.getAttribute('contenteditable') === 'true'
    }, undefined, { timeout: 20_000 })
  }

  // ---- A-1: ブラウザの戻る・進む・キャンセル・初回保存の系列一致性（両系列とも baseVersionId が null の状態から開始） ----
  // アプリ内のボタン（router.push）で系列を切り替え、同一SPAドキュメント内の履歴エントリを作る
  const switchSeriesInApp = async (target) => {
    // 現在選択中の系列のボタンは文言が「選択中」になるため、「この成果で校訂」は常に切替先の1個だけが表示される
    if (!(await page.locator('.artifact-list').isVisible().catch(() => false))) {
      await page.getByRole('button', { name: /OCR成果を切り替える・比較する/ }).click()
      await page.locator('.artifact-list').waitFor({ state: 'visible' })
    }
    await page.getByRole('button', { name: 'この成果で校訂', exact: true }).click()
    await page.waitForFunction(aid => location.search.includes(aid), `artifact=${target}`, { timeout: 15_000 })
    await page.waitForFunction(() => document.querySelector('.status-text')?.textContent?.includes('保存済みの状態です') && document.querySelector('.ocr-editor-content .ProseMirror')?.getAttribute('contenteditable') === 'true', undefined, { timeout: 15_000 })
  }

  await page.goto(`${origin}/ocr-review?id=${sourceId}&artifact=${seriesB.altoId}`)
  await waitEditorReady('古國の地図')
  await switchSeriesInApp(seriesA.altoId)

  await fillEditor('旧系列Aの未保存原稿_draft_A')
  await page.evaluate(() => history.back())
  await delay(1200)
  assert.ok(page.url().endsWith(`artifact=${seriesA.altoId}`), `戻る操作でURLがAのまま維持される: ${page.url()}`)
  assert.equal(await editorText(), '旧系列Aの未保存原稿_draft_A')
  assert.equal(await page.getByRole('button', { name: 'このまま編集を続ける' }).isVisible(), true)
  pass('A-1: dirty中のブラウザ戻る操作をキャンセルでき、URLとエディタは系列Aのまま維持される')

  await page.getByRole('button', { name: 'このまま編集を続ける' }).click()
  assert.ok(page.url().endsWith(`artifact=${seriesA.altoId}`))
  assert.equal(await editorText(), '旧系列Aの未保存原稿_draft_A')

  // キャンセル後に保存しても、系列Aにだけ初回校訂が作られ、系列Bには1件も作られないこと
  await saveEditor()
  const savedDrafts = (await adminPool.query("select body->>'baseArtifactId' as base from siso.artifacts where kind = 'ocr_revised' and body->>'text' = $1", ['旧系列Aの未保存原稿_draft_A'])).rows
  assert.deepEqual(savedDrafts, [{ base: seriesA.altoId }])
  const bRevisions = (await adminPool.query("select count(*)::int as n from siso.artifacts where kind = 'ocr_revised' and body->>'baseArtifactId' = $1", [seriesB.altoId])).rows[0].n
  assert.equal(bRevisions, 0, '系列Bに誤って初回校訂版が作られていないこと')
  pass('A-1: 両系列baseVersionId=nullの状態でも、キャンセル後の保存は旧系列Aにのみ行われ系列Bへ混入しない')

  // 系列Bへ clean 遷移してから dirty にし、ブラウザ戻る → キャンセル → 再戻る → 破棄して切り替え を確認
  await switchSeriesInApp(seriesB.altoId)
  await fillEditor('Bの未保存下書き_draft_B')
  await page.evaluate(() => history.back())
  await delay(1200)
  assert.ok(page.url().endsWith(`artifact=${seriesB.altoId}`), 'B上での戻るもキャンセルされてURLはBのまま')
  await page.getByRole('button', { name: 'このまま編集を続ける' }).click()
  assert.equal(await editorText(), 'Bの未保存下書き_draft_B')
  await page.evaluate(() => history.back())
  await delay(1200)
  assert.ok(page.url().endsWith(`artifact=${seriesB.altoId}`))
  await page.getByRole('button', { name: '変更を破棄して切り替える' }).click()
  await page.waitForFunction((aid) => location.search.includes(aid), `artifact=${seriesA.altoId}`, { timeout: 15_000 })
  await waitEditorReady('旧系列Aの未保存原稿_draft_A')
  assert.ok(!(await editorText()).includes('Bの未保存下書き_draft_B'), '破棄して切り替えたAにBの未保存下書きが残らない')
  const bCountAfter = (await adminPool.query("select count(*)::int as n from siso.artifacts where kind = 'ocr_revised' and body->>'baseArtifactId' = $1", [seriesB.altoId])).rows[0].n
  assert.equal(bCountAfter, 0)
  pass('A-1: 破棄して切り替えたAにはAの本文が読み込まれ、Bには誤保存が発生しない')

  // ブラウザ「進む」でも dirty 時に系列が保たれること（Aから clean に戻るでBへ → Bをdirtyにして進むでAへ戻ろうとする）
  await page.evaluate(() => history.back())
  await page.waitForFunction((aid) => location.search.includes(aid), `artifact=${seriesB.altoId}`, { timeout: 15_000 })
  await page.waitForFunction(() => document.querySelector('.status-text')?.textContent?.includes('保存済みの状態です'), undefined, { timeout: 15_000 })
  await fillEditor('Bの進む操作テスト用下書き')
  await page.evaluate(() => history.forward())
  await delay(1200)
  assert.ok(page.url().endsWith(`artifact=${seriesB.altoId}`), `進む操作でもURLがBのまま: ${page.url()}`)
  assert.equal(await editorText(), 'Bの進む操作テスト用下書き')
  await page.getByRole('button', { name: 'このまま編集を続ける' }).click()
  assert.equal(await editorText(), 'Bの進む操作テスト用下書き')
  pass('A-1: ブラウザの進む操作でも未保存の系列BのURLと本文が保たれる')

  // ---- A-2: 画面離脱・グローバルナビ・beforeunload・履歴からの転記の保護 ----
  await fillEditor('未保存本文を残すテスト')
  await page.getByRole('link', { name: /原文閲覧に戻る/ }).click()
  await page.getByRole('button', { name: '変更を破棄して移動する' }).waitFor({ state: 'visible' })
  assert.ok(page.url().includes('/ocr-review'), '原文閲覧への移動がいったん止められる')
  await page.locator('.confirm-dialog').getByRole('button', { name: 'キャンセル' }).click()
  assert.equal(await editorText(), '未保存本文を残すテスト')
  pass('A-2: 「原文閲覧に戻る」でConfirmDialogを出し、キャンセルすると未保存本文が残る')

  await page.locator('.sidebar nav').getByRole('link', { name: '史料を読む' }).click()
  await page.getByRole('button', { name: '変更を破棄して移動する' }).waitFor({ state: 'visible' })
  await page.locator('.confirm-dialog').getByRole('button', { name: 'キャンセル' }).click()
  assert.ok(page.url().includes('/ocr-review'))
  assert.equal(await editorText(), '未保存本文を残すテスト')
  pass('A-2: グローバルナビゲーションでも未保存ガードが働き、キャンセルで本文が残る')

  // 保存済みなら確認なしで移動できることを先に確認（その後別の履歴版を作って dirty 判定を保つ）
  await saveEditor()
  const preventedWhenClean = await page.evaluate(() => {
    const e = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(e)
    return e.defaultPrevented
  })
  assert.equal(preventedWhenClean, false, '保存済みでは beforeunload を発火させない')
  await page.getByRole('link', { name: /原文閲覧に戻る/ }).click()
  await page.waitForURL(url => url.pathname === '/sources', { timeout: 15_000 })
  assert.equal(await page.locator('.confirm-dialog').count(), 0, '保存済みでは確認ダイアログを出さず原文閲覧へ移動する')
  pass('A-2: 保存済みの場合は不要な確認ダイアログや beforeunload 警告を表示しない')

  // 再度 dirty にしてブラウザの再読み込み（実際のbeforeunloadダイアログ）を確認
  await page.goto(`${origin}/ocr-review?id=${sourceId}&artifact=${seriesA.altoId}`)
  await waitEditorReady('旧系列Aの未保存原稿_draft_A')
  await fillEditor('再読み込みでも失わせない本文')
  const preventedWhenDirty = await page.evaluate(() => {
    const e = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(e)
    return e.defaultPrevented
  })
  assert.equal(preventedWhenDirty, true, '未保存時は beforeunload がキャンセル扱い（defaultPrevented=true）になる')
  const nativeDialogs = []
  const onDialog = (dialog) => {
    nativeDialogs.push(dialog.type())
    if (dialog.type() === 'beforeunload') dialog.dismiss().catch(() => {})
    else dialog.accept().catch(() => {})
  }
  page.on('dialog', onDialog)
  await page.reload({ timeout: 4000 }).catch(() => {})
  await delay(800)
  page.off('dialog', onDialog)
  assert.ok(nativeDialogs.includes('beforeunload'), `ブラウザ再読み込みでネイティブbeforeunloadダイアログが出る: ${nativeDialogs.join(',')}`)
  assert.ok(page.url().includes('/ocr-review'))
  assert.equal(await editorText(), '再読み込みでも失わせない本文')
  pass('A-2: 実ブラウザの再読み込みでも beforeunload ダイアログが表示され、キャンセルで入力が消えない')

  // 履歴から「編集欄に写す」：未保存時はダイアログ、保存済みならダイアログなし
  const ensureHistoryOpen = async () => {
    const trigger = page.locator('button').filter({ hasText: /^校訂の履歴/ }).first()
    if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click()
    await page.getByRole('button', { name: '編集欄に写す', exact: true }).first().waitFor({ state: 'visible' })
  }
  // いったん未保存内容を保存してから履歴の1件目を作る
  await saveEditor()
  await ensureHistoryOpen()
  await fillEditor('履歴転記の前に書いた未保存の下書き')
  await ensureHistoryOpen()
  await page.getByRole('button', { name: '編集欄に写す', exact: true }).first().click()
  await page.getByRole('button', { name: '未保存の変更を置き換える' }).waitFor({ state: 'visible' })
  assert.equal(await editorText(), '履歴転記の前に書いた未保存の下書き')
  await page.locator('.confirm-dialog').getByRole('button', { name: 'キャンセル' }).click()
  assert.equal(await editorText(), '履歴転記の前に書いた未保存の下書き')
  pass('A-2: 履歴の「編集欄に写す」でも未保存本文の上書きを確認し、キャンセルで原稿が残る')

  await ensureHistoryOpen()
  await page.getByRole('button', { name: '編集欄に写す', exact: true }).first().click()
  await page.getByRole('button', { name: '未保存の変更を置き換える' }).click()
  await page.waitForFunction(() => document.querySelector('.ocr-editor-content .ProseMirror')?.textContent === '再読み込みでも失わせない本文')
  pass('A-2: 確認して承認したときだけ履歴の版で編集欄が置き換わる')

  // コピー結果が保存済みの内容と同じため dirty=false になり、保存ボタンが無効になることを確認する（追加保存はしない）
  assert.equal(await page.locator('[data-testid="save-button"]').isDisabled(), true, 'dirty=false では保存ボタンが無効になる')
  await ensureHistoryOpen()
  await page.getByRole('button', { name: '編集欄に写す', exact: true }).first().click()
  await delay(400)
  assert.equal(await page.locator('.confirm-dialog:visible').count(), 0, '保存済みなら履歴からの転記でも確認を出さない')
  pass('A-2: 保存済みなら履歴からの転記で確認ダイアログを出さない')

  // ---- 確認メモの所見切替保持（モックRunの所見f1/f2で検証・API契約変更なし） ----
  await page.locator('.history .step').nth(0).click()
  await page.locator('[data-testid="mock-detail-banner"]').waitFor({ state: 'visible' })
  await page.locator('.findings > ul button').nth(0).click()
  const judgmentSelect = page.locator('.finding-detail fieldset select')
  const evidenceArea = page.locator('.finding-detail fieldset textarea')
  await judgmentSelect.selectOption('held')
  await evidenceArea.fill('所見1の検討メモ・消えてはいけない')
  await page.locator('.findings > ul button').nth(1).click()
  assert.equal(await evidenceArea.inputValue(), '')
  assert.equal(await page.getByRole('button', { name: '判断を記録' }).isDisabled(), true, '未選択の判断は未設定のまま')
  await judgmentSelect.selectOption('dismissed')
  await evidenceArea.fill('所見2の別メモ')
  await page.locator('.findings > ul button').nth(0).click()
  assert.equal(await evidenceArea.inputValue(), '所見1の検討メモ・消えてはいけない')
  assert.equal(await judgmentSelect.inputValue(), 'held')
  await page.locator('.findings > ul button').nth(1).click()
  assert.equal(await evidenceArea.inputValue(), '所見2の別メモ')
  // フィルター変更で表示所見が絞られても下書きMapは残る
  await page.locator('.filters select').first().selectOption('issue')
  await page.locator('.filters select').first().selectOption('all')
  await page.locator('.findings > ul button').nth(0).click()
  assert.equal(await evidenceArea.inputValue(), '所見1の検討メモ・消えてはいけない')
  assert.equal(reviewPostCount, 0, '下書き保持の間に確認記録のPOSTは1回も発生しない')
  pass('確認メモ: 所見切替・フィルター変更で入力途中の判断と根拠を失わず、自動POSTも行わない')

  // ---- A-3: モック評価の明示と候補転記ブロック ----
  assert.equal(await page.locator('[data-testid="mock-run-banner"]').innerText(), 'モック評価（検証用・AIによる実評価ではありません）')
  assert.equal(await page.locator('[data-testid="mock-detail-banner"]').innerText(), 'モック評価（検証用・AIによる実評価ではありません）')
  assert.equal(await page.locator('.history .step').nth(0).locator('.mock-tag').innerText(), 'モック')
  assert.equal(await page.locator('.history .step').nth(1).locator('.mock-tag').count(), 0)
  // 2つの所見それぞれで候補文字列は読めるがボタン化されず転記できない
  assert.equal(await page.locator('.candidate-transfer-button').count(), 0)
  assert.equal(await page.locator('[data-testid="candidate-blocked"]').innerText(), '邊')
  assert.ok((await page.locator('[data-testid="candidate-block-reason"]').innerText()).includes('モック'))
  pass('A-3: モック評価は履歴ステッパー・実行情報・詳細のすべてで識別でき、候補は転記ボタンにならない')

  // 非モックと確認できるRunではバッジなし・候補ボタンから転記できること（ブロックしすぎの防止確認）
  await page.locator('.history .step').nth(1).click()
  await page.locator('[data-testid="candidate-transfer-0"]').waitFor({ state: 'visible' })
  assert.equal(await page.locator('[data-testid="mock-detail-banner"]').count(), 0)
  await page.locator('.ocr-editor-content .ProseMirror').focus()
  await page.evaluate(() => {
    const root = document.querySelector('.ProseMirror')
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const textNode = walker.nextNode()
    const range = document.createRange()
    range.setStart(textNode, 0)
    range.setEnd(textNode, 1)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
  })
  await delay(300)
  await page.locator('[data-testid="candidate-transfer-0"]').click()
  await page.waitForFunction(() => document.querySelector('.evaluation-pane + *') || Array.from(document.querySelectorAll('[role="status"]')).some(el => el.textContent?.includes('読み候補を校訂欄に転記しました。')))
  assert.ok((await editorText()).startsWith('辺'), `非モックと確認できる候補は正常に転記できる: ${await editorText()}`)
  pass('A-3: 非モック（promptVersionとmodel双方が非モック）と確認できる評価の候補だけは通常どおり転記できる')

  // ---- Minor仕上げ1: 保存POST・再取得の完了まで「保存中…」のみ表示し、その後にのみ「保存済み」を表示 ----
  // 転記で dirty なのでいったん保存して clean にしてから、系列Aの通常編集で再取得を遅延させる
  await saveEditor()
  await fillEditor('再取得待機中は保存中表示のテスト')
  const listPattern = `**/api/sources/${sourceId}/artifacts`
  let releaseListRefresh
  const listGate = new Promise(r => { releaseListRefresh = r })
  let listFetchStarted = false
  await page.route(listPattern, async (route) => {
    // 最初の1回だけ保留し、以後のリクエストはゲートなしでそのまま通す（unrouteによる二重処理を防ぐ）
    if (route.request().method() !== 'GET' || listFetchStarted) return route.continue()
    listFetchStarted = true
    await listGate
    await route.continue()
  })
  await page.locator('[data-testid="save-button"]').click()
  for (let i = 0; i < 200 && !listFetchStarted; i++) await delay(50)
  assert.equal(listFetchStarted, true, '保存後の再取得リクエストが開始されたこと')
  assert.equal(await page.locator('.status-text').innerText(), '保存中…')
  assert.equal(await page.locator('[data-testid="save-button"]').innerText(), '保存中…')
  assert.equal(await page.locator('[data-testid="save-button"]').isDisabled(), true)
  assert.equal(await page.locator('.status-text').innerText().then(t => t.includes('保存済み')), false)
  releaseListRefresh()
  await page.waitForFunction(() => document.querySelector('.status-text')?.textContent === '保存済みの状態です', undefined, { timeout: 15_000 })
  assert.equal(await page.locator('[data-testid="save-button"]').isDisabled(), true, '保存完了後（dirty=false）に保存ボタンは無効になる')
  pass('仕上げ: 保存POSTと再取得が完了するまでは「保存中…」だけが表示され、完了後にのみ「保存済み」になる')

  // ---- Minor仕上げ2: dirty === false で保存ボタン無効、本文マークの変更判定は維持される ----
  assert.equal(await page.locator('[data-testid="save-button"]').isDisabled(), true)
  const beforeMarkText = await editorText()
  await page.locator('.ocr-editor-content .ProseMirror').focus()
  await page.evaluate(() => {
    const root = document.querySelector('.ProseMirror')
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const t = walker.nextNode()
    const range = document.createRange()
    range.setStart(t, 0); range.setEnd(t, 2)
    const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range)
  })
  await delay(300)
  await page.locator('[data-testid="mark-warichu"]').click()
  assert.equal(await page.locator('.ProseMirror .siso-warichu').count(), 1, '選択範囲に割注マークが付いたこと')
  assert.equal(await editorText(), beforeMarkText, 'マーク付与では本文テキストは変わらない')
  assert.equal(await page.locator('[data-testid="save-button"]').isEnabled(), true, '本文が同じでも marks の変更で dirty になり保存ボタンが有効になる')
  await page.locator('[data-testid="mark-warichu"]').click()
  await page.waitForFunction(() => document.querySelectorAll('.ProseMirror .siso-warichu').length === 0, undefined, { timeout: 5_000 })
  await page.waitForFunction(() => document.querySelector('[data-testid="save-button"]')?.hasAttribute('disabled'), undefined, { timeout: 5_000 })
  assert.equal(await page.locator('[data-testid="save-button"]').isDisabled(), true, 'マークも元に戻ると dirty=false になり保存ボタンが再び無効になる')
  pass('仕上げ: dirty=false のときは保存ボタンが無効で、本文マークだけの変更判定（dirty）は維持される')

  // ---- CR-1: 遅延レスポンスで読み込み中は保存が拒否され、旧系列の本文が新系列へ保存されない ----
  // Bに専用の確定済み本文（校訂版）を用意する（Aとは別のheadを持たせ、fetch経路を通るようにする）
  const currentBHead = (await adminPool.query('select current_artifact_id from siso.editorial_series where source_artifact_id = $1', [seriesB.altoId])).rows[0]?.current_artifact_id ?? null
  const bRevisionRes = await context.request.post(`${origin}/api/artifacts/${seriesB.altoId}/revisions`, {
    headers: { origin },
    data: { text: '系列B専用の確定済み本文_B', baseVersionId: currentBHead, marks: [] },
  })
  assert.equal(bRevisionRes.status(), 201, `Bの校訂版をAPIで作成できる: ${bRevisionRes.status()}`)

  // 系列Aの現在のhead校訂版IDと本文をDBから取得する（このIDへのGETだけを遅延させる）
  const aHeadRow = (await adminPool.query(
    "select s.current_artifact_id as id, a.body->>'text' as text from siso.editorial_series s join siso.artifacts a on a.id = s.current_artifact_id where s.source_artifact_id = $1",
    [seriesA.altoId],
  )).rows[0]
  assert.ok(aHeadRow?.id && typeof aHeadRow.text === 'string', 'Aのhead校訂版が存在する')

  await page.goto(`${origin}/ocr-review?id=${sourceId}&artifact=${seriesB.altoId}`)
  await waitEditorReady('系列B専用の確定済み本文_B')
  assert.ok(!(await editorText()).includes(aHeadRow.text.slice(0, 6)), '切替前はBの本文がエディタに載っている')

  const headPattern = `**/api/artifacts/${aHeadRow.id}`
  let releaseHeadLoad
  const headGate = new Promise(r => { releaseHeadLoad = r })
  let headFetchStarted = false
  await page.route(headPattern, async (route) => {
    if (route.request().method() !== 'GET' || headFetchStarted) return route.continue()
    headFetchStarted = true
    await headGate
    await route.continue()
  })
  let crossSavePosts = 0
  const countCrossSave = (req) => {
    if (req.method() === 'POST' && /\/api\/artifacts\/.+\/revisions$/.test(req.url())) crossSavePosts++
  }
  page.on('request', countCrossSave)

  // アプリ内ボタンでB→Aへ切り替える（URLは先にAになるが、Aのhead本文取得はゲートで保留中）
  if (!(await page.locator('.artifact-list').isVisible().catch(() => false))) {
    await page.getByRole('button', { name: /OCR成果を切り替える・比較する/ }).click()
    await page.locator('.artifact-list').waitFor({ state: 'visible' })
  }
  await page.getByRole('button', { name: 'この成果で校訂', exact: true }).click()
  for (let i = 0; i < 200 && !headFetchStarted; i++) await delay(50)
  assert.equal(headFetchStarted, true, 'Aのhead本文取得リクエストが保留状態で開始されたこと')
  assert.ok(page.url().endsWith(`artifact=${seriesA.altoId}`), 'URLは既に切替先Aになっている状態を再現している')
  assert.equal(await editorText(), '系列B専用の確定済み本文_B', '遅延中のエディタにはまだBの本文が残っている（危険な中間状態）')

  // 1) ボタンが無効化されていること
  assert.equal(await page.locator('[data-testid="save-button"]').isDisabled(), true, '読み込み中は保存ボタンが無効化されている')
  // 2) 仮に無効化を迂回してクリックしても、saveRevision 内の resolveRevisionSaveBase が拒否してPOSTを出さないこと
  await page.locator('[data-testid="save-button"]').evaluate((el) => { el.disabled = false })
  await page.locator('[data-testid="save-button"]').click()
  await page.locator('.right-pane [role="alert"]').filter({ hasText: '読み込み中' }).waitFor({ state: 'visible', timeout: 5000 })
  // 迂回のために手で外した DOM の disabled を、Vue の仮想DOM状態（true）と一致させて元へ戻す
  await page.locator('[data-testid="save-button"]').evaluate((el) => { el.disabled = true })
  assert.equal(crossSavePosts, 0, '遅延読み込み中に revisions へのPOSTは1件も発生しない')
  const wrongBaseCountDuring = (await adminPool.query("select count(*)::int as n from siso.artifacts where kind = 'ocr_revised' and body->>'baseArtifactId' = $1 and body->>'text' = $2", [seriesA.altoId, '系列B専用の確定済み本文_B'])).rows[0].n
  assert.equal(wrongBaseCountDuring, 0)

  // ゲートを開放して本文読み込みを完了させる
  releaseHeadLoad()
  await page.waitForFunction((expected) => document.querySelector('.ocr-editor-content .ProseMirror')?.textContent === expected, aHeadRow.text, { timeout: 15_000 })
  assert.equal(await editorText(), aHeadRow.text, '読み込み完了後はAの保存済み本文に正しく切り替わる（Bの本文が残らない）')
  await page.waitForFunction(() => document.querySelector('[data-testid="save-button"]')?.hasAttribute('disabled'), undefined, { timeout: 5_000 })
  assert.equal(await page.locator('[data-testid="save-button"]').isDisabled(), true)
  page.off('request', countCrossSave)
  assert.equal(crossSavePosts, 0)
  const wrongBaseCountAfterLoad = (await adminPool.query("select count(*)::int as n from siso.artifacts where kind = 'ocr_revised' and body->>'baseArtifactId' = $1 and body->>'text' = $2", [seriesA.altoId, '系列B専用の確定済み本文_B'])).rows[0].n
  assert.equal(wrongBaseCountAfterLoad, 0, '最終的にも旧系列Bの本文がAに保存されていないこと')
  pass('CR-1: head取得が遅延している間は保存ボタン無効＋関数ガード拒否でPOSTが0件となり、旧系列Bの本文が新系列Aへ保存されない')

  console.log(`\nPhase A UI E2E: ${results.length}件すべて通過（隔離DB: ${dbName}）`)
} catch (error) {
  if (pageForDebug) {
    try {
      console.error('debug DOM:', JSON.stringify(await pageForDebug.evaluate(() => ({
        url: location.href,
        historyBtn: Array.from(document.querySelectorAll('button')).filter(b => b.textContent?.includes('校訂の履歴')).map(b => ({ text: b.textContent, expanded: b.getAttribute('aria-expanded'), state: b.getAttribute('data-state') })),
        writeBtns: Array.from(document.querySelectorAll('button')).filter(b => b.textContent?.includes('写す')).map(b => ({ text: b.textContent, visible: !!b.offsetParent })),
        dialogs: Array.from(document.querySelectorAll('.confirm-dialog')).map(d => d.textContent?.slice(0, 80)),
      }))))
    } catch {}
  }
  console.error(`✖ Phase A UI E2E 失敗（隔離DB: ${dbName}）:`, error)
  process.exitCode = 1
} finally {
  await cleanup()
}
