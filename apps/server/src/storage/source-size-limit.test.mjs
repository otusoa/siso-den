import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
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

const databaseUrl = process.env.SISO_SIZE_LIMIT_TEST_DB_URL
const serverEntry = fileURLToPath(new URL('../../../web/.output/server/index.mjs', import.meta.url))

test('直接起動のnode-serverでContent-Lengthなしの上限超過ストリームが413になることを検証する', {
  skip: !databaseUrl && 'SISO_SIZE_LIMIT_TEST_DB_URL に空の専用DBを指定してください（事前に pnpm --filter @siso-den/web build）',
  timeout: 120_000,
}, async t => {
  await access(serverEntry)
  const db = new Pool({ connectionString: databaseUrl })
  t.after(() => db.end())
  const url = new URL(databaseUrl)
  assert.match(url.pathname, /^\/siso_size_limit_test(?:_\w+)?$/)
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
  const storage = await mkdtemp(join(tmpdir(), 'siso-size-limit-'))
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
  // Vite開発プロキシを通さず、ビルド済みnode-serverを直接起動する
  const child = spawn(process.execPath, [serverEntry], {
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), SISO_DATABASE_URL: url.href, SISO_AUTH_ORIGIN: origin,
      SISO_AUTH_SECRET: secret, SISO_STORAGE_ROOT: storage, SISO_ORIGINAL_MAX_BYTES: '1048576',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(async () => {
    if (child.exitCode === null) {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      else child.kill('SIGKILL')
    }
    await rm(storage, { recursive: true, force: true })
  })
  let log = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-4000) })
  for (let i = 0; !(await fetch(origin + '/api/health').catch(() => null))?.ok; i++) {
    if (i >= 100 || child.exitCode !== null) assert.fail(log)
    await delay(200)
  }

  const auth = createAuth(drizzle(db), { origin, secret })
  const email = 'owner@example.invalid'
  const password = 'Local-Registration-Password-123'
  const { user } = await auth.api.signUpEmail({ body: { name: 'owner', email, password } })
  await db.query('update siso.auth_user set role=$2,email_verified=true where id=$1', [user.id, 'owner'])
  const signIn = await auth.api.signInEmail({ body: { email, password }, asResponse: true })
  const cookie = signIn.headers.getSetCookie().map(line => line.split(';', 1)[0]).join('; ')
  const endpoint = origin + '/api/sources/1/originals'

  // Content-Length付きの事前拒否も直接起動経路で確認する
  const form = new FormData()
  form.set('version', '1')
  form.set('format', 'pdf')
  form.set('file', new Blob([Buffer.alloc(1024 * 1024 + 1)], { type: 'application/pdf' }), 'big.pdf')
  const knownLength = await fetch(endpoint, { method: 'POST', headers: { origin, cookie }, body: form })
  assert.equal(knownLength.status, 413)
  assert.equal((await knownLength.json()).error.code, 'size_limit')

  // Content-Lengthなしのチャンク送信。Keep-Aliveソケットの使い回しを避けるためagent:falseを使う
  const sendChunkedOversized = () => new Promise((resolve, reject) => {
    const req = httpRequest(endpoint, {
      method: 'POST',
      agent: false,
      headers: { origin, cookie, 'content-type': 'multipart/form-data; boundary=oversized' },
    }, response => {
      let bodyText = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { bodyText += chunk })
      response.on('end', () => {
        let parsed
        try { parsed = JSON.parse(bodyText) } catch { parsed = { raw: bodyText } }
        resolve({ status: response.statusCode, body: parsed })
        body.destroy()
        req.end()
      })
      response.resume()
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

  for (let i = 0; i < 10; i++) {
    const response = await sendChunkedOversized()
    assert.equal(response.status, 413, `trial ${i + 1}: ${log}`)
    assert.equal(response.body?.error?.code, 'size_limit')
  }
})
