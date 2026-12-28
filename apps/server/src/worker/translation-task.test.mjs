import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { makeWorkerUtils, run } from 'graphile-worker'
import { Pool } from 'pg'
import { createAuth } from '../auth/auth.ts'
import { registerRightsRevision } from '../c2/rights.ts'
import { adoptEditorialRevision, createEditorialRevision } from '../editorial/service.ts'
import { seedC2Fixture } from '../../tests-c2/helpers.mjs'
import { createTranslationTask, enqueueTranslation, processTranslation, recoverExhaustedTranslations } from './translation-task.ts'
import { readTranslationOutput, selectTranslationProvider, translationMockModel, translationProviderRequest, translationSettings } from '../evaluation/providers/translation.ts'
import { sha256Hex } from '../c2/canon.ts'
import { appendCostAdjustmentInTx } from '../c2/budget-ledger.ts'
import { withTx } from '../c2/tx.ts'

const adminUrl = process.env.SISO_TRANSLATION_TEST_ADMIN_URL
const appUrl = process.env.SISO_TRANSLATION_TEST_APP_URL
const before = '朝まだき、里人は川のほとりに集ひたり。'
const target = '翁は、雨降らば道を改むべしと言へり。'
const after = 'そののち、皆おのおのの家へ帰りぬ。'
const text = [before, target, after].join('\n\n')
const modern = '老人は、雨が降ったら別の道を通るべきだと言った。'

test('翻訳DTO・Provider選択・文脈ハッシュと応答を検証する', async t => {
  const env = { ...process.env }
  t.after(() => {
    for (const key of ['SISO_TRANSLATION_PROVIDER', 'SISO_TRANSLATION_MOCK_ENABLED']) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
  })
  process.env.SISO_TRANSLATION_MOCK_ENABLED = 'true'
  process.env.SISO_TRANSLATION_PROVIDER = 'moonshot'
  assert.equal(selectTranslationProvider(), null)
  process.env.SISO_TRANSLATION_PROVIDER = 'local_mock'
  assert.equal(selectTranslationProvider('unapproved'), null)
  const adapter = selectTranslationProvider()
  const request = translationProviderRequest.parse({
    purpose: 'translation', sourceId: 1, artifactId: '00000000-0000-4000-8000-000000000001', version: 2,
    mode: 'adopted', paragraph: 1, inputHash: 'a'.repeat(64), target, before, after,
    instruction: '対象段落のみを訳してください。', promptVersion: 'v1', providerId: translationMockModel,
    modelId: translationMockModel, settings: translationSettings,
  })
  for (const change of [{ purpose: 'ocr_evaluate' }, { target: '' }, { inputHash: 'bad' }, { images: [] }]) {
    assert.equal(translationProviderRequest.safeParse({ ...request, ...change }).success, false)
  }
  const expectedBodySha256 = sha256Hex(adapter.buildRequestBody({ request }))
  assert.equal((await adapter.invoke({ request: { ...request, before: after }, expectedBodySha256 })).errorClass, 'invalid_request')
  const result = await adapter.invoke({ request, expectedBodySha256 })
  assert.equal(result.ok, true)
  assert.equal(result.requestBodySha256, expectedBodySha256)
  assert.equal(readTranslationOutput(result.body).translation, modern)
  assert.equal(readTranslationOutput('{"translation":1}'), null)
})

test('許諾済み合成史料の現代語訳を実API・Graphile・校訂画面で検証する', { skip: !adminUrl || !appUrl, timeout: 240_000 }, async t => {
  for (const raw of [adminUrl, appUrl]) {
    const url = new URL(raw)
    assert.equal(url.hostname, '127.0.0.1')
    assert.match(url.pathname, /^\/siso_translation_[a-z0-9_]+_test$/)
  }
  assert.equal(new URL(adminUrl).pathname, new URL(appUrl).pathname)
  const admin = new Pool({ connectionString: adminUrl })
  const app = new Pool({ connectionString: appUrl })
  const storage = await mkdtemp(join(tmpdir(), 'siso-translation-test-'))
  let vite
  let browser
  let worker
  t.after(async () => {
    await browser?.close()
    await worker?.stop()
    if (vite?.pid && vite.exitCode === null) {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(vite.pid), '/T', '/F'], { stdio: 'ignore' })
      else vite.kill('SIGTERM')
    }
    await Promise.all([admin.end(), app.end()])
    await rm(storage, { force: true, recursive: true })
  })

  await migrate(drizzle(admin), { migrationsFolder: fileURLToPath(new URL('../db/migrations', import.meta.url)) })
  for (const file of ['c2-transfer.sql', 'permissions.sql']) {
    await admin.query(await readFile(new URL(`../db/${file}`, import.meta.url), 'utf8'))
  }
  const utils = await makeWorkerUtils({ pgPool: admin })
  await utils.migrate()
  await utils.release()
  await admin.query(await readFile(new URL('../db/register-ocr-job.sql', import.meta.url), 'utf8'))
  const budgetId = (await admin.query("insert into siso.budgets (label,limit_cents) values ('translation:mock:budget',2) returning id")).rows[0].id
  process.env.SISO_TRANSLATION_MOCK_ENABLED = 'true'
  process.env.SISO_TRANSLATION_MOCK_BUDGET_ID = budgetId
  process.env.SISO_TRANSLATION_PROVIDER = 'local_mock'

  const fx = await seedC2Fixture(admin, storage, { visibility: 'member' })
  const actor = { id: fx.actorId, role: 'researcher', stopped: false }
  const owner = { id: fx.ownerId, role: 'owner', stopped: false }
  const original = (await admin.query('select body from siso.artifacts where id=$1', [fx.rawId])).rows[0].body
  const appDb = drizzle(app)
  const saved = await createEditorialRevision(appDb, { actor, baseArtifactId: fx.altoId, baseVersionId: null, text })
  assert.ok(saved.ok)
  const adopted = await adoptEditorialRevision(appDb, { actor, artifactId: saved.value.id, expectedSourceVersion: 1 })
  assert.ok(adopted.ok)
  const draft = await createEditorialRevision(appDb, { actor, baseArtifactId: fx.altoId, baseVersionId: saved.value.id, text })
  assert.ok(draft.ok)
  const request = { artifactId: saved.value.id, mode: 'adopted', paragraph: 1 }
  const draftRequest = { artifactId: draft.value.id, mode: 'draft', paragraph: 1 }
  assert.equal((await enqueueTranslation(app, fx.sourceId, actor.id, request)).error, 'TRANSLATION_NOT_PERMITTED')
  const permit = {
    sourceId: fx.sourceId,
    rules: [{ action: 'external-ai-transfer', effect: 'permit', purposes: ['translation'], providerIds: ['local-translation-mock-v1'], evidenceIds: ['fixture'] }],
    evidence: [{ id: 'fixture', basisType: 'synthetic-fixture', uri: 'https://example.invalid/fixture', verifiedBy: owner.id, verifiedAtMs: Date.now() }],
  }
  await registerRightsRevision(app, owner, permit)

  const queue = async input => {
    const result = await enqueueTranslation(app, fx.sourceId, actor.id, input)
    assert.ok(result.id, JSON.stringify(result))
    return result.id
  }
  const response = { translation: modern, notes: [], uncertainties: ['試験用の不確実性'], interpretationCautions: [] }
  const checkedMock = input => {
    assert.deepEqual([input.before, input.target, input.after], [before, target, after])
    return response
  }
  const denied = () => assert.fail('拒否対象のモックが呼ばれた')
  const exhausted = await queue(request)
  const readJob = async () => (await admin.query(
    'select attempts,max_attempts,locked_by from graphile_worker._private_jobs where key=$1', [`translation:${exhausted}`],
  )).rows[0]
  const unlocker = await makeWorkerUtils({ pgPool: admin })
  try {
    for (let seq = 1; seq <= 3; seq++) {
      const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', `
        import { run } from 'graphile-worker'
        import { Pool } from 'pg'
        import { processTranslation } from './src/worker/translation-task.ts'
        const pool = new Pool({ connectionString: process.env.SISO_TRANSLATION_TEST_APP_URL })
        await run({
          connectionString: process.env.SISO_TRANSLATION_TEST_ADMIN_URL,
          taskList: { 'translation:run': ({ runId }) => processTranslation(pool, runId, () => {
            console.log('TRANSLATION_FINALIZING')
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500)
            process.exit(42)
          }) },
          noHandleSignals: true, pollInterval: 50,
        })
      `], { cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'] })
      const exited = new Promise(resolve => child.once('exit', resolve))
      const started = new Promise((resolve, reject) => {
        child.stdout.on('data', chunk => { if (String(chunk).includes('TRANSLATION_FINALIZING')) resolve() })
        child.once('exit', code => reject(new Error(`Workerが準備前に終了: ${code}`)))
        child.once('error', reject)
      })
      await started
      const job = await readJob()
      assert.equal(job.attempts, seq)
      assert.equal(job.max_attempts, 3)
      assert.ok(job.locked_by)
      assert.equal(await recoverExhaustedTranslations(app), 0)
      assert.equal(await exited, 42)
      assert.equal(await recoverExhaustedTranslations(app), 0)
      // 死亡が確認できたWorkerだけをGraphileの管理APIで解錠する。
      await unlocker.forceUnlockWorkers([job.locked_by])
      if (seq < 3) {
        assert.equal(await recoverExhaustedTranslations(app), 0)
        await admin.query('update graphile_worker._private_jobs set run_at=now() where key=$1', [`translation:${exhausted}`])
      }
    }
  } finally {
    await unlocker.release()
  }
  const recovered = await Promise.all([recoverExhaustedTranslations(app), recoverExhaustedTranslations(app)])
  assert.equal(recovered.reduce((total, count) => total + count), 1)
  await processTranslation(app, exhausted, denied)
  assert.equal(await recoverExhaustedTranslations(app), 0)
  const ended = (await admin.query(
    `select r.status,a.outcome,b.state from siso.runs r
     join siso.attempts a on a.run_id=r.id join siso.budget_reservations b on b.run_id=r.id where r.id=$1`, [exhausted],
  )).rows[0]
  assert.deepEqual(ended, { status: 'failed', outcome: 'retry_exhausted', state: 'released' })
  assert.deepEqual((await admin.query(
    `select l.kind from siso.budget_ledger_entries l join siso.budget_reservations b on b.id=l.reservation_id
     where b.run_id=$1 order by l.created_at`, [exhausted],
  )).rows.map(row => row.kind), ['reserve', 'release'])

  for (const scenario of ['expired', 'changed', 'prohibited', 'valid']) {
    const deadline = Date.now() + 5000
    const rules = scenario === 'expired' ? [{ ...permit.rules[0], validUntilMs: deadline }] : permit.rules
    await registerRightsRevision(app, owner, { ...permit, rules })
    const runId = await queue(request)
    await assert.rejects(processTranslation(app, runId, () => { throw new Error('準備済み') }), /準備済み/)
    const control = await admin.connect()
    const ready = Promise.withResolvers()
    let execution
    let competingRecovery
    let calls = 0
    try {
      await control.query('begin')
      await control.query('select pg_advisory_xact_lock(73950, hashtext($1))', [budgetId])
      const observed = { async connect() {
        const client = await app.connect()
        return {
          release: discard => client.release(discard),
          query(sql, params) {
            if (sql.includes('pg_advisory_xact_lock(73950')) ready.resolve(client.processID)
            return client.query(sql, params)
          },
        }
      } }
      execution = processTranslation(observed, runId, input => {
        calls++
        return checkedMock(input)
      })
      const pid = await Promise.race([ready.promise, execution.then(() => assert.fail('予算待機前に終了'))])
      for (let i = 0; ; i++) {
        const blocked = (await control.query('select $1::int = any(pg_blocking_pids($2)) as blocked', [control.processID, pid])).rows[0].blocked
        if (blocked) break
        assert.ok(i < 100, '予算ロック待ちが確認できない')
        await delay(20)
      }
      if (scenario === 'expired') {
        assert.ok(Date.now() < deadline, '待機前に許諾が失効')
        await delay(deadline - Date.now() + 20)
      }
      if (scenario === 'changed' || scenario === 'prohibited') {
        await registerRightsRevision(app, owner, { ...permit, rules: [{
          ...permit.rules[0], effect: scenario === 'changed' ? 'permit' : 'prohibit',
        }] })
      }
      if (scenario === 'valid') {
        // Graphile解錠と別経路からの再配送が重なった状態を作り、成果確定にRunロックを先取させる。
        await admin.query('update graphile_worker._private_jobs set attempts=max_attempts where key=$1', [`translation:${runId}`])
        const recovering = Promise.withResolvers()
        const observedRecovery = {
          query: (...args) => app.query(...args),
          async connect() {
            const client = await app.connect()
            return {
              release: discard => client.release(discard),
              query(sql, params) {
                if (sql.includes("kind='translate' for update")) recovering.resolve()
                return client.query(sql, params)
              },
            }
          },
        }
        competingRecovery = recoverExhaustedTranslations(observedRecovery)
        await Promise.race([recovering.promise, competingRecovery.then(() => assert.fail('回収対象が見つからない'))])
      }
      await control.query('commit')
      await execution
      if (competingRecovery) assert.equal(await competingRecovery, 0)
    } finally {
      await control.query('rollback')
      control.release()
      await execution
      await competingRecovery
    }
    const allowed = scenario === 'valid'
    assert.equal(calls, allowed ? 1 : 0, scenario)
    await processTranslation(app, runId, denied)
    const verified = (await admin.query(
      `select r.status,b.state,d.allowed from siso.runs r
       join siso.budget_reservations b on b.run_id=r.id join siso.transfer_decisions d on d.run_id=r.id
       where r.id=$1`, [runId],
    )).rows
    assert.deepEqual(verified, [{ status: allowed ? 'succeeded' : 'failed', state: allowed ? 'settled' : 'released', allowed }], scenario)
  }
  await registerRightsRevision(app, owner, permit)
  const draftRun = await queue(draftRequest)
  assert.ok((await adoptEditorialRevision(appDb, { actor, artifactId: draft.value.id, expectedSourceVersion: 2 })).ok)
  // 実プロセスを成果確定Txの途中で終了させ、別接続から同じRunを再配送する。
  const interrupted = spawnSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', `
    import { Pool } from 'pg'
    import { processTranslation } from './src/worker/translation-task.ts'
    const pool = new Pool({ connectionString: process.env.SISO_TRANSLATION_TEST_APP_URL })
    await processTranslation(pool, process.argv[1], () => process.exit(42))
    await pool.end()
  `, draftRun], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(interrupted.status, 42, interrupted.stderr)
  assert.equal((await admin.query('select status from siso.runs where id=$1', [draftRun])).rows[0].status, 'running')
  const restarted = new Pool({ connectionString: appUrl })
  try {
    await Promise.all([processTranslation(restarted, draftRun, checkedMock), processTranslation(app, draftRun, checkedMock)])
  } finally {
    await restarted.end()
  }
  const draftRows = (await admin.query('select body from siso.artifacts where run_id=$1', [draftRun])).rows
  assert.equal(draftRows.length, 1)
  assert.equal(draftRows[0].body.reference.mode, 'draft')
  assert.equal(draftRows[0].body.reference.version, 1)
  assert.equal(draftRows[0].body.reference.artifactId, draft.value.id)

  const noBudget = await queue(request)
  await admin.query('update siso.budgets set limit_cents=0 where id=$1', [budgetId])
  await processTranslation(app, noBudget, denied)
  await admin.query('update siso.budgets set limit_cents=2 where id=$1', [budgetId])
  const noRecord = await queue(request)
  const recordFailure = {
    async connect() {
      const client = await app.connect()
      return {
        release: discard => client.release(discard),
        query(sql, params) {
          if (sql.includes('insert into siso.attempts')) throw new Error('送信前記録の障害を模擬')
          return client.query(sql, params)
        },
      }
    },
  }
  await assert.rejects(processTranslation(recordFailure, noRecord, denied), /送信前記録/)
  assert.equal((await admin.query('select id from siso.budget_reservations where run_id=$1', [noRecord])).rowCount, 0)
  const revoked = await queue(request)
  await registerRightsRevision(app, owner, { ...permit, rules: [{ ...permit.rules[0], effect: 'prohibit' }] })
  await processTranslation(app, revoked, denied)
  await processTranslation(app, noRecord, denied)
  for (const runId of [noBudget, noRecord, revoked]) {
    assert.equal((await admin.query('select status from siso.runs where id=$1', [runId])).rows[0].status, 'failed')
  }
  await registerRightsRevision(app, owner, permit)

  const port = await new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
  const origin = `http://127.0.0.1:${port}`
  const secret = 'local-translation-test-secret-0123456789abcdef'
  const auth = createAuth(drizzle(admin), { origin, secret })
  async function signIn(role) {
    const email = `translation-${role}@example.invalid`
    const password = 'Local-Translation-Password-123'
    const { user } = await auth.api.signUpEmail({ body: { name: role, email, password } })
    await admin.query('update siso.auth_user set role=$2,email_verified=true where id=$1', [user.id, role])
    const response = await auth.api.signInEmail({ body: { email, password }, asResponse: true })
    const pairs = response.headers.getSetCookie().map(line => line.split(';', 1)[0])
    return { header: pairs.join('; '), cookies: pairs.map(pair => ({
      name: pair.slice(0, pair.indexOf('=')), value: pair.slice(pair.indexOf('=') + 1), url: origin,
    })) }
  }
  const researcher = await signIn('researcher')
  const member = await signIn('member')
  const webRoot = fileURLToPath(new URL('../../../web', import.meta.url))
  vite = spawn(process.execPath, [join(webRoot, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--bypass-lock'], {
    cwd: webRoot,
    env: { ...process.env, SISO_DATABASE_URL: appUrl, SISO_AUTH_ORIGIN: origin, SISO_AUTH_SECRET: secret, SISO_STORAGE_ROOT: storage },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  for (const stream of [vite.stdout, vite.stderr]) stream.on('data', chunk => { log = (log + chunk).slice(-5000) })
  for (let i = 0; ; i++) {
    if ((await fetch(`${origin}/api/health`).catch(() => null))?.ok) break
    if (i >= 100 || vite.exitCode !== null) assert.fail(log)
    await delay(500)
  }
  const api = (path, cookie, body) => fetch(`${origin}${path}`, {
    method: body ? 'POST' : 'GET', headers: { origin, cookie, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  })
  const path = `/api/sources/${fx.sourceId}/translations`
  assert.equal((await api(path, member.header)).status, 403)
  assert.equal((await api(path, member.header, request)).status, 403)
  assert.equal((await api(`/api/runs/${draftRun}`, member.header)).status, 404)
  const cancelled = await api(path, researcher.header, request)
  assert.equal(cancelled.status, 202)
  const cancelledRun = (await cancelled.json()).runId
  assert.equal((await api(`/api/runs/${cancelledRun}/cancel`, researcher.header, {})).status, 200)
  await processTranslation(app, cancelledRun, denied)
  assert.equal((await admin.query('select status from siso.runs where id=$1', [cancelledRun])).rows[0].status, 'cancelled')
  assert.equal(await recoverExhaustedTranslations(app), 0)
  worker = await run({ pgPool: admin, taskList: { 'translation:run': createTranslationTask(app) }, pollInterval: 100, noHandleSignals: true })
  const first = await api(path, researcher.header, { artifactId: saved.value.id, paragraph: 1 })
  assert.equal(first.status, 202, await first.clone().text())
  const { runId } = await first.json()
  const second = await api(path, researcher.header, request)
  assert.equal(second.status, 202)
  const regenerated = (await second.json()).runId
  let items
  for (let i = 0; i <= 100; i++) {
    const history = await (await api(path, researcher.header)).json()
    items = history.history.filter(item => [runId, regenerated].includes(item.run.id))
    if (items.length === 2 && items.every(item => item.run.status === 'succeeded')) break
    if (i === 100) assert.fail(JSON.stringify(items))
    await delay(200)
  }
  assert.notEqual(items[0].artifactId, items[1].artifactId)
  for (const item of items) {
    assert.equal(item.result.reference.version, 2)
    assert.equal(item.result.reference.mode, 'adopted')
    assert.equal(item.result.reference.artifactId, saved.value.id)
    assert.equal(item.result.sourceText, target)
    assert.equal(item.result.translation, modern)
    assert.equal((await api(`/api/artifacts/${item.artifactId}`, member.header)).status, 404)
  }

  const { chromium } = createRequire(join(webRoot, 'package.json'))('playwright-core')
  browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ channel: 'msedge', headless: true }))
  const page = await browser.newPage()
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.context().addCookies(researcher.cookies)
  await page.goto(`${origin}/ocr-review?id=${fx.sourceId}`)
  try {
    await page.getByText('AI現代語訳', { exact: true }).click({ timeout: 60_000 })
  } catch (error) {
    console.error({ pageErrors, page: (await page.locator('body').innerText()).slice(0, 1500), log })
    throw error
  }
  const panel = page.locator('.translation-panel')
  await panel.getByLabel('対象段落').selectOption('1')
  await panel.getByRole('button', { name: 'モックで現代語訳を実行' }).click()
  await panel.getByText(/^完了・.*・第3版$/).waitFor()
  await panel.getByText(/^完了・.*・第3版$/).click()
  await panel.getByText(modern, { exact: true }).filter({ visible: true }).waitFor()
  await panel.getByText(target, { exact: true }).filter({ visible: true }).last().waitFor()

  assert.deepEqual((await admin.query('select body from siso.artifacts where id=$1', [fx.rawId])).rows[0].body, original)
  assert.equal((await admin.query('select body from siso.source_revisions where source_id=$1 and version=2', [fx.sourceId])).rows[0].body, text)
  assert.deepEqual((await admin.query('select reserved_cents,used_cents,uncertain_cents from siso.budgets where id=$1', [budgetId])).rows[0],
    { reserved_cents: 0, used_cents: 0, uncertain_cents: 0 })

  await worker.stop()
  worker = undefined
  const invalid = await queue(request)
  await processTranslation(app, invalid, () => ({
    body: '{"unexpected":true}', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
  }))
  const readState = async runId => (await admin.query(
    `select r.status,a.outcome,a.usage_units,b.state from siso.runs r
     left join siso.attempts a on a.run_id=r.id left join siso.budget_reservations b on b.run_id=r.id
     where r.id=$1`, [runId],
  )).rows[0]
  assert.deepEqual(await readState(invalid), { status: 'failed', outcome: 'invalid_response', usage_units: 5, state: 'settled' })
  // 隔離したTask実行でタイムアウト後の保守確保が並行Runの予約を阻止することを確かめる。
  await admin.query('update siso.budgets set limit_cents=1 where id=$1', [budgetId])
  const timeoutRun = await queue(request)
  const competingRun = await queue(request)
  const calling = Promise.withResolvers()
  let timeoutCalls = 0
  const timed = processTranslation(app, timeoutRun, (_input, signal) => {
    timeoutCalls++
    calling.resolve()
    return new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }))
  })
  await Promise.race([calling.promise, timed.then(() => assert.fail('モック呼び出し前に終了'))])
  await Promise.all([timed, processTranslation(app, competingRun, denied)])
  assert.equal(timeoutCalls, 1)
  assert.deepEqual(await readState(timeoutRun), { status: 'unknown', outcome: 'unknown', usage_units: 0, state: 'uncertain' })
  assert.deepEqual(await readState(competingRun), { status: 'failed', outcome: null, usage_units: null, state: null })
  await processTranslation(app, timeoutRun, denied)
  assert.equal(await recoverExhaustedTranslations(app), 0)
  await admin.query('update siso.budgets set limit_cents=2 where id=$1', [budgetId])
  const missing = await queue(request)
  await processTranslation(app, missing, () => ({ body: JSON.stringify(response), usage: null }))
  assert.deepEqual(await readState(missing), { status: 'unknown', outcome: 'unknown', usage_units: 0, state: 'uncertain' })
  await processTranslation(app, missing, denied)
  assert.equal((await admin.query('select id from siso.artifacts where run_id=any($1)', [[invalid, timeoutRun, missing]])).rowCount, 0)
  assert.deepEqual((await admin.query('select reserved_cents,used_cents,uncertain_cents from siso.budgets where id=$1', [budgetId])).rows[0],
    { reserved_cents: 0, used_cents: 0, uncertain_cents: 2 })
  for (const runId of [timeoutRun, missing]) {
    const confirm = () => withTx(app, tx => appendCostAdjustmentInTx(tx, {
      runId, confirmedCostCents: 0, adjustmentId: 'fixture-confirmed-no-charge',
    }))
    assert.deepEqual(await confirm(), { ok: true, duplicate: false, deltaCents: 0 })
    assert.deepEqual(await confirm(), { ok: true, duplicate: true })
    assert.equal((await readState(runId)).status, 'unknown')
  }
  assert.deepEqual((await admin.query('select reserved_cents,used_cents,uncertain_cents from siso.budgets where id=$1', [budgetId])).rows[0],
    { reserved_cents: 0, used_cents: 0, uncertain_cents: 0 })
})
