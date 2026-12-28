import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { makeWorkerUtils } from 'graphile-worker'
import { createAuth } from '../auth/auth.ts'
import { createOcrTask } from '../worker/ocr-task.ts'
import { getOcrConfig } from '../ocr/config.ts'

const databaseUrl = process.env.SISO_OCR_LIFECYCLE_TEST_DB_URL
const serverRequire = createRequire(import.meta.url)
const { Pool } = serverRequire('pg')

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

// 日本語の行を描いた4ページの合成PDF・PNG2枚をOCR用venvのPillowで生成する（実史料・外部送信なし）
async function makeFixtures(dir) {
  await mkdir(dir, { recursive: true })
  const script = `
from pathlib import Path
import sys
from PIL import Image, ImageDraw, ImageFont
out = Path(sys.argv[1])
font = ImageFont.truetype(r'C:/Windows/Fonts/msgothic.ttc', 40)
pages = []
for n in range(1, 5):
    img = Image.new('RGB', (800, 600), 'white')
    d = ImageDraw.Draw(img)
    for i in range(5):
        d.text((60, 40 + i * 100), f'神理教 御日誌 第{n}巻 その{i+1} 合成検証', font=font, fill='black')
    pages.append(img)
pages[0].save(out / 'four.pdf', save_all=True, append_images=pages[1:], resolution=150)
pages[0].save(out / 'second.png')
pages[1].save(out / 'third.png')
pages[2].save(out / 'fourth.png')
`
  const config = getOcrConfig()
  execFileSync(config.python, ['-c', script, dir], { timeout: 60_000 })
  return {
    pdf: await readFile(join(dir, 'four.pdf')),
    pngB: await readFile(join(dir, 'second.png')),
    pngC: await readFile(join(dir, 'third.png')),
    pngD: await readFile(join(dir, 'fourth.png')),
  }
}

test('隔離DBでOCR実行ライフサイクル・二重防止・状態復元・進捗を検証する', {
  skip: !databaseUrl && 'SISO_OCR_LIFECYCLE_TEST_DB_URL に空の専用DBを指定してください',
  timeout: 900_000,
}, async (t) => {
  const parsed = new URL(databaseUrl)
  assert.ok(['localhost', '127.0.0.1'].includes(parsed.hostname), 'localhost専用DBのみ許可')
  assert.match(parsed.pathname, /^\/siso_ocr_lifecycle_test(?:_\w+)?$/, '専用DB名のみ許可')
  assert.ok(!parsed.search, '接続先クエリ文字列は指定しない')

  const admin = new Pool({ connectionString: databaseUrl, max: 6 })
  t.after(() => admin.end())
  await admin.query('drop schema if exists siso cascade; drop schema if exists graphile_worker cascade; drop schema if exists drizzle cascade;')
  await admin.query(`
    do $$ begin
      if not exists (select from pg_roles where rolname = 'siso_app') then
        create role siso_app login password 'local-registration-app';
      end if;
    end $$;
  `)
  await migrate(drizzle(admin), { migrationsFolder: fileURLToPath(new URL('../db/migrations', import.meta.url)) })
  const workerUtils = await makeWorkerUtils({ connectionString: databaseUrl })
  try { await workerUtils.migrate() } finally { await workerUtils.release() }
  for (const name of ['permissions.sql', 'register-ocr-job.sql']) {
    await admin.query(await readFile(new URL('../db/' + name, import.meta.url), 'utf8'))
  }

  const appUrl = new URL(databaseUrl)
  appUrl.username = 'siso_app'
  appUrl.password = 'local-registration-app'
  const appPool = new Pool({ connectionString: appUrl.href, max: 6 })
  t.after(() => appPool.end())

  const storage = await mkdtemp(join(tmpdir(), 'siso-ocr-lifecycle-'))
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const secret = 'local-ocr-lifecycle-secret-0123456789abcdef'
  const webRoot = fileURLToPath(new URL('../../../web', import.meta.url))
  const vite = spawn(process.execPath, [join(webRoot, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--bypass-lock'], {
    cwd: webRoot,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      USERPROFILE: process.env.USERPROFILE, NODE_ENV: 'development',
      SISO_DATABASE_URL: appUrl.href, SISO_AUTH_ORIGIN: origin, SISO_AUTH_SECRET: secret,
      SISO_STORAGE_ROOT: storage, SISO_OCR_DEVICE: 'cpu',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let viteLog = ''
  for (const stream of [vite.stdout, vite.stderr]) stream.on('data', chunk => { viteLog = (viteLog + chunk).slice(-4000) })
  t.after(async () => {
    if (vite.exitCode === null) {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(vite.pid), '/T', '/F'], { stdio: 'ignore' })
      else vite.kill()
    }
    await rm(storage, { recursive: true, force: true }).catch(() => {})
  })
  for (let i = 0; !(await fetch(origin + '/api/health').catch(() => null))?.ok; i++) {
    if (i >= 120 || vite.exitCode !== null) assert.fail(viteLog)
    await delay(500)
  }

  const auth = createAuth(drizzle(admin), { origin, secret })
  async function signIn(role) {
    const email = role + '@example.invalid'
    const password = 'Local-Lifecycle-Password-123'
    const { user } = await auth.api.signUpEmail({ body: { name: role, email, password } })
    await admin.query('update siso.auth_user set role=$2,email_verified=true where id=$1', [user.id, role])
    const response = await auth.api.signInEmail({ body: { email, password }, asResponse: true })
    const pairs = response.headers.getSetCookie().map(line => line.split(';', 1)[0])
    return { cookie: pairs.join('; '), browserCookies: pairs.map(pair => ({
      name: pair.slice(0, pair.indexOf('=')), value: pair.slice(pair.indexOf('=') + 1), url: origin,
    })) }
  }
  const owner = await signIn('owner')
  const request = (path, init = {}) => fetch(origin + path, {
    ...init, headers: { origin, cookie: owner.cookie, ...init.headers },
  })

  const createdSource = await request('/api/sources', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'OCRライフサイクル合成史料' }),
  })
  assert.equal(createdSource.status, 201, await createdSource.clone().text())
  const sourceId = (await createdSource.json()).id

  const fixtureDir = await mkdtemp(join(tmpdir(), 'siso-ocr-fixtures-'))
  t.after(() => rm(fixtureDir, { recursive: true, force: true }))
  const fixtures = await makeFixtures(fixtureDir)
  async function upload(bytes, mimeType, filename) {
    const form = new FormData()
    form.set('version', '1')
    if (mimeType === 'application/pdf') form.set('format', 'pdf')
    form.set('file', new Blob([bytes], { type: mimeType }), filename)
    const res = await request(`/api/sources/${sourceId}/originals`, { method: 'POST', body: form })
    assert.equal(res.status, 201, await res.clone().text())
    return res.json()
  }
  const fileA = await upload(fixtures.pdf, 'application/pdf', 'four.pdf')
  const fileB = await upload(fixtures.pngB, 'image/png', 'second.png')
  const fileC = await upload(fixtures.pngC, 'image/png', 'third.png')
  const fileD = await upload(fixtures.pngD, 'image/png', 'fourth.png')
  const baseRunsUrl = `/api/sources/${sourceId}/runs`
  const postRun = (body) => request(baseRunsUrl, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'ocr', ...body }),
  })
  const getRuns = async (query = '') => {
    const res = await request(baseRunsUrl + query)
    assert.equal(res.status, 200)
    return (await res.json()).runs
  }
  const cancelByApi = async (id) => {
    const res = await request(`/api/runs/${id}/cancel`, { method: 'POST' })
    assert.equal(res.status, 200)
    return res.json()
  }
  const runRow = async (id) => (await admin.query('select * from siso.runs where id=$1', [id])).rows[0]
  const artifactCount = async (id) => Number((await admin.query('select count(*)::int as c from siso.artifacts where run_id=$1', [id])).rows[0].c)

  // 1. 同時8並行POST・別タブ相当の逐次POST・タイムアウト後の再試行でRunもJobも1件のまま
  const simultaneous = await Promise.all(Array.from({ length: 8 }, () => postRun({ inputVersion: 1, originalFileId: fileA.id })))
  assert.equal(simultaneous.filter(r => r.status === 201).length, 1, '新規201は1件だけ')
  assert.ok(simultaneous.every(r => r.status === 200 || r.status === 201))
  const dedupIds = new Set(await Promise.all(simultaneous.map(r => r.json().then(body => body.id))))
  assert.equal(dedupIds.size, 1, '同時POSTで二重Runが作られないこと')
  const firstRunId = [...dedupIds][0]
  assert.equal((await (await postRun({ inputVersion: 1, originalFileId: fileA.id })).json()).id, firstRunId)
  // クライアント側が応答を受け取る前に切断（タイムアウト相当）→ 再送しても既存Runと照合できる
  const abortCtl = new AbortController()
  const timedOutRequest = fetch(origin + baseRunsUrl, {
    method: 'POST', headers: { origin, cookie: owner.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'ocr', inputVersion: 1, originalFileId: fileA.id }), signal: abortCtl.signal,
  }).catch(e => e)
  setTimeout(() => abortCtl.abort(), 5)
  await timedOutRequest
  const afterTimeout = await (await postRun({ inputVersion: 1, originalFileId: fileA.id })).json()
  assert.equal(afterTimeout.id, firstRunId, 'タイムアウト後の再試行は既存Runを返す')
  assert.equal((await admin.query('select count(*)::int as c from siso.runs')).rows[0].c, 1)
  assert.equal(Number((await admin.query('select count(*)::int as c from graphile_worker._private_jobs')).rows[0].c), 1, 'ジョブ登録も重複しない')
  assert.equal((await runRow(firstRunId)).progress_total, 4, '作成時に対象ページ数が固定される')

  // 実行権限のある第三者も同じRunを返す／閲覧不可のmemberにはRun一覧も見せない
  const member = await signIn('member')
  const memberList = await fetch(origin + baseRunsUrl, { headers: { cookie: member.cookie } })
  assert.equal(memberList.status, 404, 'visibility=researcherのRun一覧をmemberは参照できない')

  // 一覧APIはArtifactではなくRunを正本とする（pendingの間は成果物なしで返る）
  const pendingSummaries = await getRuns()
  assert.equal(pendingSummaries[0].status, 'pending')
  assert.equal(pendingSummaries[0].hasArtifacts, false)
  assert.equal(pendingSummaries[0].altoArtifactId, null)
  await cancelByApi(firstRunId)
  assert.equal((await postRun({ inputVersion: 1, originalFileId: fileA.id })).id !== firstRunId, true, '終端後の再実行は別Runとして許可')
  await admin.query("update siso.runs set status='cancelled', finalized_at=now() where kind='ocr' and status='pending'")

  // 2. 実OCR + 実ページ進捗（batchSize=1）・リロード/画面離脱の復元・成果対応・過去成果物の保持
  const config = getOcrConfig({ device: 'cpu', batchSize: 1 })
  const ocrTask = createOcrTask({ pool: appPool, storageRoot: storage, config })
  const taskHelpers = (signal = new AbortController().signal) => ({ logger: { warn: () => {} }, abortSignal: signal })
  const execOne = async (id) => {
    const run = (await admin.query('select id from siso.runs where id=$1', [id])).rows[0]
    await ocrTask({ runId: run.id }, taskHelpers())
  }

  const r1 = await (await postRun({ inputVersion: 1, originalFileId: fileA.id })).json()
  assert.equal(r1.progressTotal, 4)
  const r1Promise = execOne(r1.id)
  const progressSamples = new Set()
  let runningPollOk = false
  const browser = await (createRequire(join(webRoot, 'package.json'))('playwright-core')).chromium
    .launch({ channel: process.env.SISO_OCR_LIFECYCLE_BROWSER ?? 'msedge', headless: true })
  t.after(() => browser.close())

  const context = await browser.newContext()
  await context.addCookies(owner.browserCookies)
  const page = await context.newPage()
  // Vite初回依存最適化を済ませてから本検証へ入る
  await page.goto(origin + '/ocr-review')
  await page.getByRole('heading', { name: 'OCR結果の確認・校訂' }).waitFor({ timeout: 60_000 })
  await page.goto(`${origin}/sources?id=${sourceId}&version=1`)
  await page.getByLabel('原典ファイル').selectOption(fileA.id)

  const detailPoll = (async () => {
    for (let i = 0; i < 240; i++) {
      const res = await request(`/api/runs/${r1.id}`)
      const body = await res.json()
      if (body.progressCurrent !== null && body.progressCurrent !== undefined) progressSamples.add(body.progressCurrent)
      if (!runningPollOk && body.status === 'running') {
        runningPollOk = true
        const concurrent = await postRun({ inputVersion: 1, originalFileId: fileA.id })
        const concurrentBody = await concurrent.json()
        if (concurrent.status === 200) {
          assert.equal(concurrentBody.id, r1.id, '実行中の追加要求は同一Runへ収束')
        } else {
          // 照合の直後に終端へ進んだ場合は、別Runの新規作成が正当（実行中の二重作成ではない）
          assert.equal(concurrent.status, 201)
          assert.ok(['succeeded', 'failed', 'cancelled', 'unknown'].includes((await runRow(r1.id)).status))
        }
      }
      if (['succeeded', 'failed', 'unknown', 'cancelled'].includes(body.status)) return body
      await delay(300)
    }
    throw new Error('OCR Run が時間内に終了しませんでした: ' + JSON.stringify([...progressSamples]))
  })()
  const [finishedR1] = await Promise.all([detailPoll, r1Promise])
  assert.equal(finishedR1.status, 'succeeded', '失敗時の理由: ' + JSON.stringify(finishedR1.attempts))
  assert.equal(finishedR1.progressCurrent, 4)
  assert.equal(finishedR1.progressTotal, 4)
  const increasing = [...progressSamples].sort((a, b) => a - b)
  assert.ok(increasing.includes(0) && increasing.includes(1) && increasing.includes(4), '実ページ進捗が段階的に増える: ' + JSON.stringify(increasing))
  assert.ok(runningPollOk)
  assert.equal(await artifactCount(r1.id), 2, '成功Runのocr_raw/ocr_altoが1組だけ作られる')

  // 実行中に画面を開き・離れ・戻り・再読み込みしても、サーバーのRunと進捗が復元される（次の長めのRunで検証）
  const r2 = await (await postRun({ inputVersion: 1, originalFileId: fileA.id })).json()
  assert.notEqual(r2.id, r1.id, '明示的な再実行は新しいRunを作る')
  let r2Done = false
  const r2Promise = execOne(r2.id).finally(() => { r2Done = true })
  await page.goto(`${origin}/sources?id=${sourceId}&version=1`)
  await page.getByText('実行中', { exact: true }).waitFor({ timeout: 30_000 })
  await page.locator('progress').waitFor({ state: 'visible' })
  assert.equal(await page.getByRole('button', { name: 'OCRを実行', exact: true }).isDisabled(), true, '実行中は実行ボタンが無効化される')
  assert.ok(await page.locator('text=' + r2.id).count() >= 1, '実行中Run IDが表示される')
  // 別画面（OCR結果確認画面）へ移動して戻る
  await page.getByRole('link', { name: 'OCR結果の確認・校訂', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/ocr-review')
  await page.goto(`${origin}/sources?id=${sourceId}&version=1`)
  await page.getByText('実行中', { exact: true }).waitFor({ timeout: 30_000 })
  // ブラウザ再読み込み
  await page.reload()
  await page.getByText('実行中', { exact: true }).waitFor({ timeout: 30_000 })
  assert.ok(await page.locator('text=' + r2.id).count() >= 1, 'リロード後も同じRunが復元される')
  assert.equal(await page.locator('progress').count(), 1)
  await r2Promise
  assert.equal(r2Done, true)
  assert.equal(await artifactCount(r2.id), 2)
  assert.equal(await artifactCount(r1.id), 2, '再実行しても過去の成果物は消えない')

  // 成果確定後の表示・対応するALTOへの導線・/ocr-review での過去/最新の両系列の閲覧
  await page.goto(`${origin}/sources?id=${sourceId}&version=1`)
  await page.getByText('OCR完了（成果確定済み）', { exact: true }).waitFor({ timeout: 30_000 })
  await page.getByText('OCR成果物（生出力・ALTO）が保存されています。').waitFor()
  const r2Summary = (await getRuns(`?originalFileId=${fileA.id}`)).find(r => r.id === r2.id)
  assert.ok(r2Summary.altoArtifactId && r2Summary.hasArtifacts)
  await page.getByRole('link', { name: 'このRunのOCR結果を確認する' }).click()
  await page.waitForURL(url => url.pathname === '/ocr-review' && url.searchParams.get('artifact') === r2Summary.altoArtifactId)
  await page.getByText('（全 2 系列中', { exact: false }).waitFor({ timeout: 60_000 })
  // 過去のRunの成果物もURL指定で閲覧・校訂画面に表示できる
  const r1Summary = (await getRuns(`?originalFileId=${fileA.id}`)).find(r => r.id === r1.id)
  await page.goto(`${origin}/ocr-review?id=${sourceId}&artifact=${r1Summary.altoArtifactId}`)
  await page.waitForURL(url => url.searchParams.get('artifact') === r1Summary.altoArtifactId)
  await page.getByText('（全 2 系列中', { exact: false }).waitFor({ timeout: 60_000 })

  // 3. Worker停止相当の中断→再試行で二重成果が出ないこと（明示ページ範囲1-4は全ページ指定(null)と別条件）
  const retryRun = await (await postRun({ inputVersion: 1, originalFileId: fileA.id, pageFrom: 1, pageTo: 4 })).json()
  const abort = new AbortController()
  const interrupted = ocrTask({ runId: retryRun.id }, taskHelpers(abort.signal)).catch(e => e)
  setTimeout(() => abort.abort(), 12_000)
  await interrupted
  const midRow = await runRow(retryRun.id)
  assert.equal(midRow.status, 'running', 'Worker停止由来の中断ではRunをcancelled/failedにしない')
  assert.equal(await artifactCount(retryRun.id), 0, '中断試行では成果を作らない')
  await execOne(retryRun.id)
  assert.equal((await runRow(retryRun.id)).status, 'succeeded')
  assert.equal(await artifactCount(retryRun.id), 2, '再試行後の成果は1組のみ')
  await execOne(retryRun.id) // 成果確定後のジョブ再配信
  assert.equal(await artifactCount(retryRun.id), 2, '終端後の再実行で二重成果が増えない')

  // 4. 取消: 利用者取消後に実行が戻っても成果が確定しない・取消済みUIと再実行導線
  const cancelRun = await (await postRun({ inputVersion: 1, originalFileId: fileB.id })).json()
  await page.goto(`${origin}/sources?id=${sourceId}&version=1`)
  await page.getByLabel('原典ファイル').selectOption(fileB.id)
  await page.getByText('実行待ち', { exact: true }).waitFor({ timeout: 30_000 })
  await page.getByRole('button', { name: '実行を取消' }).click()
  await page.getByText('取消済み', { exact: true }).waitFor({ timeout: 30_000 })
  await execOne(cancelRun.id)
  assert.equal((await runRow(cancelRun.id)).status, 'cancelled')
  assert.equal(await artifactCount(cancelRun.id), 0, '取消後のタスク実行でも成果は確定しない')

  // 5. 失敗: 実際のハッシュ不一致失敗を発生させ、安全な理由と再実行ボタンが出ること
  const failRun = await (await postRun({ inputVersion: 1, originalFileId: fileC.id })).json()
  const storedC = join(storage, 'originals', fileC.id)
  const originalCBytes = await readFile(storedC)
  await writeFile(storedC, Buffer.from('corrupted-input'))
  await execOne(failRun.id)
  await writeFile(storedC, originalCBytes)
  const failedRow = await runRow(failRun.id)
  assert.equal(failedRow.status, 'failed')
  assert.equal(failedRow.result, 'original_hash_mismatch')
  await page.getByLabel('原典ファイル').selectOption(fileC.id)
  await page.getByText('失敗', { exact: true }).waitFor({ timeout: 30_000 })
  await page.getByText('原典ファイルの内容が登録時と一致しないため', { exact: false }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'OCRを再実行' }).isEnabled(), true)
  const pageText = await page.locator('main').innerText()
  assert.ok(!pageText.includes(storage) && !pageText.includes('stack'), '内部パスやスタックを公開表示しない')

  // 6. 結果不明: 自動再送はせず、明示的な2段階の確認を経た場合のみ新しいRunとして再実行できること
  const unknownRun = await (await postRun({ inputVersion: 1, originalFileId: fileC.id })).json()
  assert.notEqual(unknownRun.id, failRun.id, '失敗後の明示再実行自体はサーバーでも拒否されない')
  await admin.query("update siso.runs set status='unknown', result='artifact_verification_failed', finalized_at=now() where id=$1", [unknownRun.id])
  await admin.query(
    "insert into siso.attempts (run_id, seq, provider, outcome, result) values ($1, 1, 'ndlocr-lite', 'unknown', 'artifact_verification_failed')",
    [unknownRun.id],
  )
  let autoPosts = 0
  page.on('request', req => { if (req.method() === 'POST' && req.url().endsWith('/runs')) autoPosts++ })
  await page.goto(`${origin}/sources?id=${sourceId}&version=1`)
  await page.getByLabel('原典ファイル').selectOption(fileC.id)
  await page.getByText('結果不明', { exact: true }).waitFor({ timeout: 30_000 })
  await page.getByText('自動での再送は行いません', { exact: false }).waitFor()
  assert.equal(await page.getByRole('button', { name: 'OCRを実行', exact: true }).count(), 0)
  const unknownRerun = page.getByRole('button', { name: 'OCRを再実行', exact: true })
  assert.equal(await unknownRerun.isEnabled(), true, '結果不明にも再実行ボタンがある')
  // 1回目のクリックは確認表示のみで、まだ新しいRunを作らない
  await unknownRerun.click()
  await page.getByRole('button', { name: '確認して新しいRunを実行' }).waitFor()
  await page.getByRole('button', { name: 'やめる' }).click()
  await page.getByRole('button', { name: '状態を再取得' }).click()
  await delay(2500)
  assert.equal(autoPosts, 0, '確認完了前や状態再取得からブラウザが自動再送しない')
  assert.equal(Number((await admin.query("select count(*)::int as c from siso.runs where original_file_id=$1", [fileC.id])).rows[0].c), 2)

  // 利用者が内容を確認して最終確定ボタンを押した場合だけ、過去Runを残したまま新しいRunが作られる
  await unknownRerun.click()
  await page.getByRole('button', { name: '確認して新しいRunを実行' }).click()
  await page.getByText('実行待ち', { exact: true }).waitFor({ timeout: 30_000 })
  assert.equal(autoPosts, 1, '新規Run作成は最終確認操作の1回だけ')
  const runsOfC = Number((await admin.query("select count(*)::int as c from siso.runs where original_file_id=$1", [fileC.id])).rows[0].c)
  assert.equal(runsOfC, 3, '結果不明を含む過去Runを保持したまま新規Runが追加される')
  assert.equal(Number((await admin.query("select count(*)::int as c from siso.runs where id=$1 and status='unknown'", [unknownRun.id])).rows[0].c), 1)
  const latestPendingC = (await getRuns(`?originalFileId=${fileC.id}`)).find(r => r.status === 'pending')
  await cancelByApi(latestPendingC.id)

  // 別原典への切替: originalC(unknown)・originalB(cancelled)・originalA(succeeded) が混ざらない
  await page.getByLabel('原典ファイル').selectOption(fileB.id)
  await page.getByText('取消済み', { exact: true }).waitFor({ timeout: 10_000 })
  await page.getByLabel('原典ファイル').selectOption(fileA.id)
  await page.getByText('OCR完了（成果確定済み）', { exact: true }).waitFor({ timeout: 10_000 })

  // 7. 通信断（サーバーは受付成功・クライアントは応答喪失）からの照合と、別原典Dでの未実行表示
  await page.getByLabel('原典ファイル').selectOption(fileD.id)
  await page.getByText('まだOCRは実行されていません。', { exact: false }).waitFor({ timeout: 30_000 })
  await page.getByRole('button', { name: 'OCRを実行', exact: true }).waitFor()
  let intercepted = 0
  const interceptedStatuses = []
  await page.route(`**/api/sources/${sourceId}/runs`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    intercepted++
    try {
      const response = await route.fetch()
      interceptedStatuses.push(response.status())
    } finally {
      await route.abort().catch(() => {})
    }
  })
  await page.getByRole('button', { name: 'OCRを実行', exact: true }).click()
  try {
    await page.getByText('実行待ち', { exact: true }).waitFor({ timeout: 30_000 })
  } catch (error) {
    assert.fail(`応答喪失後の実行待ち復元に失敗（statuses=${JSON.stringify(interceptedStatuses)}）: ${error.message}\n${await page.locator('main').innerText().catch(() => '')}`)
  }
  await delay(2000)
  assert.deepEqual(interceptedStatuses, [201])
  assert.equal(intercepted, 1, '応答喪失時にクライアントが勝手に再送しない')
  const dRuns = await getRuns(`?originalFileId=${fileD.id}`)
  assert.equal(dRuns.length, 1, 'サーバー上に既存Runが1件だけ作られている')
  await page.unroute(`**/api/sources/${sourceId}/runs`)
  await page.reload()
  await page.getByText('実行待ち', { exact: true }).waitFor({ timeout: 30_000 })
  assert.ok(await page.locator('text=' + dRuns[0].id).count() >= 1, '応答喪失で受け取れなかったRunも再読み込みで復元される')
  assert.equal(r2Done, true)
})
