import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { makeWorkerUtils } from 'graphile-worker'
import { Pool } from 'pg'
import { createAuth } from '../auth/auth.ts'

const databaseUrl = process.env.SISO_REGISTRATION_TEST_DB_URL

function syntheticPdf() {
  const content = 'BT /F1 24 Tf 24 100 Td (Synthetic source) Tj ET\n'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 160] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    '<< /Length ' + content.length + ' >>\nstream\n' + content + 'endstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = pdf.length
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n'
    return offset
  })
  const start = pdf.length
  pdf += 'xref\n0 6\n0000000000 65535 f \n'
  for (const offset of offsets) pdf += String(offset).padStart(10, '0') + ' 00000 n \n'
  return Buffer.from(pdf + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n')
}

test('隔離DBで史料登録・原典PDF・プレビュー・手動OCRを検証する', {
  skip: !databaseUrl && 'SISO_REGISTRATION_TEST_DB_URL に空の専用DBを指定してください',
  timeout: 240_000,
}, async t => {
  const db = new Pool({ connectionString: databaseUrl })
  t.after(() => db.end())
  const url = new URL(databaseUrl)
  assert.match(url.pathname, /^\/siso_registration_test(?:_\w+)?$/)
  assert.equal((await db.query("select to_regnamespace('siso')")).rows[0].to_regnamespace, null, '空の専用DBが必要')
  await db.query(`
    do $$ begin
      if not exists (select from pg_roles where rolname = 'siso_app') then
        create role siso_app login password 'local-registration-app';
      end if;
    end $$;
  `)
  await migrate(drizzle(db), { migrationsFolder: fileURLToPath(new URL('../db/migrations', import.meta.url)) })
  const worker = await makeWorkerUtils({ connectionString: databaseUrl })
  try {
    await worker.migrate()
  } finally {
    await worker.release()
  }
  for (const file of ['permissions.sql', 'register-ocr-job.sql']) {
    await db.query(await readFile(new URL('../db/' + file, import.meta.url), 'utf8'))
  }
  url.username = 'siso_app'
  url.password = 'local-registration-app'
  const storage = await mkdtemp(join(tmpdir(), 'siso-registration-'))
  const port = await new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
  const origin = 'http://127.0.0.1:' + port
  const secret = 'local-registration-test-secret-0123456789'
  const webRoot = fileURLToPath(new URL('../../../web', import.meta.url))
  const vite = spawn(process.execPath, [join(webRoot, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--bypass-lock'], {
    cwd: webRoot,
    env: {
      ...process.env, SISO_DATABASE_URL: url.href, SISO_AUTH_ORIGIN: origin, SISO_AUTH_SECRET: secret,
      SISO_STORAGE_ROOT: storage, SISO_ORIGINAL_MAX_BYTES: '1048576',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(async () => {
    if (vite.exitCode === null) {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(vite.pid), '/T', '/F'], { stdio: 'ignore' })
      else vite.kill()
    }
    await rm(storage, { recursive: true, force: true })
  })
  let log = ''
  for (const stream of [vite.stdout, vite.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-4000) })
  for (let i = 0; !(await fetch(origin + '/api/health').catch(() => null))?.ok; i++) {
    if (i >= 100 || vite.exitCode !== null) assert.fail(log)
    await delay(500)
  }

  const auth = createAuth(drizzle(db), { origin, secret })
  async function signIn(role) {
    const email = role + '@example.invalid'
    const password = 'Local-Registration-Password-123'
    const { user } = await auth.api.signUpEmail({ body: { name: role, email, password } })
    await db.query('update siso.auth_user set role=$2,email_verified=true where id=$1', [user.id, role])
    const response = await auth.api.signInEmail({ body: { email, password }, asResponse: true })
    const pairs = response.headers.getSetCookie().map(line => line.split(';', 1)[0])
    return { cookie: pairs.join('; '), browserCookies: pairs.map(pair => ({
      name: pair.slice(0, pair.indexOf('=')), value: pair.slice(pair.indexOf('=') + 1), url: origin,
    })) }
  }
  const owner = await signIn('owner')
  const researcher = await signIn('researcher')
  const member = await signIn('member')
  const request = (path, init = {}, actor = owner) => fetch(origin + path, {
    ...init, headers: { origin, cookie: actor.cookie, ...init.headers },
  })
  const create = (actor, key) => request('/api/sources', {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key },
    body: JSON.stringify({ title: '合成史料', initialMetadata: { period: '江戸後期ごろ' } }),
  }, actor)
  assert.equal((await create(researcher, randomUUID())).status, 403)
  const key = randomUUID()
  const attempts = await Promise.all([create(owner, key), create(owner, key)])
  for (const response of attempts) assert.equal(response.status, 201, await response.clone().text())
  const [source, replay] = await Promise.all(attempts.map(response => response.json()))
  assert.equal(source.id, replay.id)
  assert.equal((await db.query('select count(*)::int as total from siso.sources')).rows[0].total, 1)
  const path = '/api/sources/' + source.id
  const endpoint = path + '/originals'
  const pdf = syntheticPdf()
  const upload = (bytes = pdf, mime = 'application/pdf', name = 'sample.pdf', actor = owner) => {
    const form = new FormData()
    form.set('version', '1')
    form.set('format', 'pdf')
    form.set('file', new Blob([bytes], { type: mime }), name)
    return request(endpoint, { method: 'POST', body: form }, actor)
  }
  assert.equal((await upload(pdf, 'application/pdf', 'a.pdf', researcher)).status, 403)
  assert.equal((await upload(pdf, 'image/png')).status, 415)
  assert.equal((await upload(Buffer.from('<html>fake</html>'))).status, 422)
  assert.equal((await upload(Buffer.from('%PDF-1.7\nstartxref\n0\n%%EOF\n'))).status, 422)
  assert.equal((await upload(pdf.subarray(0, -8))).status, 422)
  assert.equal((await upload(Buffer.alloc(1024 * 1024 + 1))).status, 413)
  const oversized = await new Promise((resolve, reject) => {
    const req = httpRequest(origin + endpoint, {
      method: 'POST',
      headers: { origin, cookie: owner.cookie, 'content-type': 'multipart/form-data; boundary=oversized' },
    }, response => {
      response.resume()
      resolve(response.statusCode)
      body.destroy()
      req.end()
    })
    const body = Readable.from((function* () {
      yield '--oversized\r\nContent-Disposition: form-data; name="file"; filename="big.pdf"\r\nContent-Type: application/pdf\r\n\r\n'
      const chunk = Buffer.alloc(1024 * 1024, 32)
      yield chunk
      yield chunk
      yield '\r\n--oversized--\r\n'
    })())
    req.on('error', reject)
    req.setTimeout(20_000, () => req.destroy(new Error('サイズ上限の応答がありません')))
    body.pipe(req)
  })
  assert.equal(oversized, 413, log)
  const incomplete = await request(endpoint, {
    method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=interrupted' },
    body: '--interrupted\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4\n',
  })
  assert.equal(incomplete.status, 400)
  assert.deepEqual(await (await request(endpoint + '?version=1')).json(), { originals: [] })

  await writeFile(join(storage, 'originals'), '')
  assert.equal((await upload()).status, 503)
  assert.deepEqual(await readdir(join(storage, 'staging')), [])
  await rename(join(storage, 'originals'), join(storage, 'blocked-originals'))
  await mkdir(join(storage, 'originals'))
  await db.query(`
    create function siso.reject_original_commit() returns trigger language plpgsql as
    $$ begin raise exception 'test commit failure'; end $$;
    create constraint trigger reject_original_commit after insert on siso.original_files
    deferrable initially deferred for each row execute function siso.reject_original_commit();
  `)
  const rolledBack = await upload()
  assert.equal(rolledBack.status, 503, await rolledBack.clone().text())
  assert.deepEqual(await readdir(join(storage, 'originals')), [])
  assert.deepEqual(await readdir(join(storage, 'staging')), [])
  assert.equal((await db.query('select id from siso.original_files')).rowCount, 0)
  await db.query('drop trigger reject_original_commit on siso.original_files')

  const duplicate = await Promise.all([upload(pdf, 'application/pdf', '../folder\\sample.pdf'), upload(pdf, 'application/pdf', '../folder\\sample.pdf')])
  assert.deepEqual(duplicate.map(response => response.status).sort(), [201, 409], await duplicate[0].clone().text())
  const original = await duplicate.find(response => response.status === 201).json()
  assert.equal(original.filename, 'sample.pdf')
  assert.equal(original.sha256, createHash('sha256').update(pdf).digest('hex'))
  assert.deepEqual(await readdir(join(storage, 'originals')), [original.id])
  assert.deepEqual(await readdir(join(storage, 'staging')), [])
  const originalUrl = endpoint + '/' + original.id
  assert.deepEqual(Buffer.from(await (await request(originalUrl)).arrayBuffer()), pdf)
  const preview = await request(originalUrl + '/preview', {}, researcher)
  assert.equal(preview.status, 200, await (preview.ok ? Promise.resolve('') : preview.clone().text()))
  assert.equal(preview.headers.get('content-type'), 'image/png')
  assert.equal((await request(originalUrl + '/preview', {}, member)).status, 404)
  assert.equal((await request(endpoint + '?version=1', {}, member)).status, 404)
  const revision = await (await request(path + '/revisions/1', {}, researcher)).json()
  assert.deepEqual(revision.metadata, { period: '江戸後期ごろ' })

  const { chromium } = createRequire(join(webRoot, 'package.json'))('playwright-core')
  const browser = await chromium.launch({ channel: process.env.SISO_REGISTRATION_BROWSER ?? 'msedge', headless: true })
  try {
    const context = await browser.newContext()
    await context.addCookies(owner.browserCookies)
    const page = await context.newPage()
    // Viteの初回依存最適化による再読み込みは、登録操作の前に済ませる。
    await page.goto(origin + '/ocr-review')
    await page.getByRole('heading', { name: 'OCR結果の確認・校訂' }).waitFor({ timeout: 60_000 })
    await page.goto(origin + '/sources')
    await page.getByRole('link', { name: '新規史料登録' }).click()
    await page.getByLabel('史料名').fill('画面からの合成史料')
    await page.getByLabel('著者・編者').fill('検証用編者')
    await page.getByLabel('成立年代').fill('年代不詳')
    await page.getByLabel('原典PDF').setInputFiles({ name: 'generated.pdf', mimeType: 'application/pdf', buffer: pdf })
    await page.getByRole('button', { name: '入力内容を確認' }).click()
    await page.route('**/api/sources', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      const response = await route.fetch()
      assert.equal(response.status(), 201)
      await route.abort()
    }, { times: 1 })
    await page.getByRole('button', { name: '史料を登録してPDFを保存' }).click()
    await page.getByRole('alert').filter({ hasText: '保存結果を確認できませんでした' }).waitFor()
    await page.route('**/originals', route => route.abort(), { times: 1 })
    await page.getByRole('button', { name: '再試行' }).click()
    await page.getByText('「画面からの合成史料」を登録しました', { exact: false }).waitFor()
    await page.getByRole('alert').filter({ hasText: '保存結果を確認できませんでした' }).waitFor()
    await page.getByRole('button', { name: '再試行' }).click()
    await page.getByRole('heading', { name: '画面からの合成史料' }).waitFor()
    await page.waitForFunction(() => document.querySelector('img[alt="原典の 1 ページ"]')?.naturalWidth > 0)
    await page.getByText('OCR実行設定', { exact: true }).click()
    assert.equal((await db.query('select id from siso.runs')).rowCount, 0, 'OCRは自動実行しない')
    await page.getByRole('button', { name: 'OCRを実行' }).click()
    await page.getByText('OCRを受け付けました', { exact: false }).waitFor()
    assert.equal((await db.query("select id from siso.runs where kind='ocr' and status='pending'")).rowCount, 1)
    const review = page.getByRole('link', { name: 'OCR結果の確認・校訂' })
    assert.match(await review.getAttribute('href'), /^\/ocr-review\?id=\d+$/)
    await review.click()
    await page.waitForURL(url => url.pathname === '/ocr-review' && url.searchParams.has('id'), { timeout: 60_000 })
    assert.equal((await db.query('select id from siso.sources')).rowCount, 2)
  } finally {
    await browser.close()
  }
})
