import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { makeWorkerUtils, run, runOnce } from 'graphile-worker'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { discardStagedOriginal, originalPath, publishOriginal, stageOriginal } from '../../src/storage/originals.ts'
import { cancelEvaluation, createEvaluationTask, evaluationTask, isolatedPool, recordReview, startEvaluation } from './evaluation.ts'

const url = process.env.SISO_QA06_DB_URL
const regions = [
  { id: 'line', page: 1, rect: [0, 0, 20, 40] as [number, number, number, number], lineId: 'line_1', text: '葛\u{E0100}字', imageBase64: 'YQ==' },
  { id: 'missing', page: 1, rect: [21, 0, 20, 40] as [number, number, number, number], text: '', imageBase64: 'Yg==' },
  { id: 'valid', page: 1, rect: [0, 0, 20, 40] as [number, number, number, number], text: '例', imageBase64: 'Yw==' },
  { id: 'omitted', page: 1, rect: [0, 0, 20, 40] as [number, number, number, number], text: '', imageBase64: 'ZA==' },
  { id: 'invalid', page: 1, rect: [0, 0, 20, 40] as [number, number, number, number], text: '', imageBase64: 'ZQ==' },
]
const findings = [
  { regionId: 'line', state: 'evaluated', findings: [
    { id: 'f1', kind: 'issue', issue: 'substitution', evidence: '字形', range: [0, 2], candidates: ['葛\u{E0101}', '葛'] },
    { id: 'f2', kind: 'unreadable', evidence: '枠端', range: [2, 3], reportedRect: [98, 98, 1, 2] },
  ] },
  { regionId: 'missing', state: 'evaluated', findings: [
    { id: 'f3', kind: 'issue', issue: 'omission', evidence: 'OCR行のない画線', rect: [21, 0, 10, 10] },
  ] },
  { regionId: 'valid', state: 'evaluated', findings: [{ id: 'f4', kind: 'no_issue', evidence: '一致' }] },
  { regionId: 'invalid', state: 'evaluated', findings: [{ id: 'f5', kind: 'unreadable', evidence: '不明', candidates: ['字'] }] },
]

test('OCR-QA-07 隔離DB・製品ストレージ・制限ロールとGraphile Worker', { skip: !url, timeout: 45000 }, async t => {
  const pool = isolatedPool(url!)
  pool.on('error', error => t.diagnostic(error.message))
  t.after(() => pool.end())
  const storageRoot = await mkdtemp(join(tmpdir(), 'siso-qa07-'))
  t.after(() => rm(storageRoot, { recursive: true, force: true }))
  await migrate(drizzle(pool), { migrationsFolder: fileURLToPath(new URL('../../src/db/migrations', import.meta.url)) })
  const settings = { pgPool: pool, noHandleSignals: true, pollInterval: 50, concurrency: 2 }
  const workerUtils = await makeWorkerUtils(settings)
  t.after(() => workerUtils.release())
  await workerUtils.migrate()
  await pool.query(`
    do $$ begin
      if not exists (select from pg_roles where rolname = 'siso_app') then
        create role siso_app nologin;
      end if;
    end $$;
    create or replace function siso.register_ocr_evaluation_job(run_id uuid)
    returns bigint language sql strict security definer set search_path = pg_catalog, pg_temp as $$
      select (graphile_worker.add_job('poc_ocr_evaluate', json_build_object('runId', run_id),
        job_key := run_id::text)).id
      from siso.runs where id = run_id and kind = 'ocr_evaluate' and status = 'pending';
    $$;
    revoke all on function siso.register_ocr_evaluation_job(uuid) from public;
    grant execute on function siso.register_ocr_evaluation_job(uuid) to siso_app;
  `)
  await pool.query(await readFile(new URL('../../src/db/permissions.sql', import.meta.url), 'utf8'))
  const app = new Pool({ connectionString: url, options: '-c role=siso_app' })
  app.on('error', error => t.diagnostic(error.message))
  t.after(() => app.end())
  assert.deepEqual((await app.query(`select current_user as role,
    has_schema_privilege(current_user, 'graphile_worker', 'USAGE') as queue_access,
    has_column_privilege(current_user, 'siso.artifacts', 'body', 'UPDATE') as artifact_write
  `)).rows[0], { role: 'siso_app', queue_access: false, artifact_write: false })
  const actorId = randomUUID()
  await pool.query(
    `insert into siso.auth_user (id, name, email, email_verified, created_at, updated_at, role)
     values ($1, 'fixture', $2, true, now(), now(), 'researcher')`, [actorId, `${actorId}@example.invalid`],
  )
  const source = async () => (await pool.query<{ id: number }>(
    "insert into siso.sources (title) values ('QA-06 fixture') returning id",
  )).rows[0].id
  const sourceId = await source()
  await pool.query("insert into siso.source_revisions (source_id, version, body) values ($1, 1, 'original'), ($1, 2, 'next')",
    [sourceId])

  const originals = new Map<number, Awaited<ReturnType<typeof stageOriginal>>>()
  async function fixture(inputVersion: number, seq: number) {
    let entry = originals.get(inputVersion)
    if (!entry) {
      const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=', 'base64')
      entry = await stageOriginal(storageRoot, bytes)
      await publishOriginal(storageRoot, entry)
      await discardStagedOriginal(storageRoot, entry)
      await pool.query(
        `insert into siso.original_files (id, source_id, version, filename, size, sha256, mime_type)
         values ($1, $2, $3, 'fixture.png', $4, $5, 'image/png')`,
        [entry.id, sourceId, inputVersion, entry.size, entry.sha256],
      )
      originals.set(inputVersion, entry)
    }
    const { id: originalFileId, sha256: hash } = entry
    const { rows: [ocr] } = await pool.query<{ id: string }>(
      `insert into siso.runs (kind, source_id, input_version, original_file_id, created_by, status)
       values ('ocr', $1, $2, $3, $4, 'succeeded') returning id`, [sourceId, inputVersion, originalFileId, actorId],
    )
    const { rows } = await pool.query<{ id: string }>(
      `insert into siso.artifacts (source_id, output_version, seq, run_id, kind, body)
       values ($1, $2, $3, $4, 'ocr_raw', $5), ($1, $2, $3 + 1, $4, 'ocr_alto', $5) returning id`,
      [sourceId, inputVersion, seq, ocr.id, JSON.stringify({
        inputOriginalFileId: originalFileId, inputSha256: hash, pages: [{ page: 1, width: 60, height: 60 }],
      })],
    )
    return { sourceId, inputVersion, originalFileId, ocrRunId: ocr.id, rawId: rows[0].id, altoId: rows[1].id }
  }
  const fixed = await fixture(1, 1)
  const next = await fixture(2, 1)
  const otherRun = await fixture(1, 3)
  async function budget(limit = 30) {
    return (await pool.query<{ id: string }>(
      "insert into siso.budgets (label, limit_cents) values ('mock fixture', $1) returning id", [limit],
    )).rows[0].id
  }
  const counts = async (id: string) => (await pool.query(
    'select reserved_cents, used_cents from siso.budgets where id = $1', [id],
  )).rows[0]
  const start = (budgetId: string, subset = regions) => startEvaluation(app, actorId, { ...fixed, budgetId, regions: subset }, storageRoot)
  const status = async (id: string) => (await pool.query(
    'select status, result from siso.runs where id = $1', [id],
  )).rows[0]
  const results = async (id: string) => (await pool.query(
    'select id, body, adopted from siso.artifacts where run_id = $1', [id],
  )).rows
  const sent = async (transferId: string) => (await pool.query(
    'select * from siso.attempts where id = $1', [transferId],
  )).rows[0]
  const options = (overrides = {}): Parameters<typeof createEvaluationTask>[1] => ({
    id: 'qa06-mock', version: '1', costCents: 10,
    maySend: async () => 'synthetic-rights-v1',
    call: async (payload, transferId) => {
      const attempt = await sent(transferId)
      assert.equal(attempt.outcome, 'send_pending')
      const record = JSON.parse(attempt.result)
      assert.equal(record.rightsVersion, 'synthetic-rights-v1')
      assert.equal(record.manifest.payloadHash, createHash('sha256').update(payload).digest('hex'))
      const requested = new Set(JSON.parse(payload).regions.map((item: { id: string }) => item.id))
      return { usageUnits: 3, result: JSON.stringify(findings.filter(item => requested.has(item.regionId))) }
    },
    reconcile: async () => ({ unknown: true }),
    ...overrides,
  })
  const work = (mock = options()) => runOnce({ ...settings, taskList: { [evaluationTask]: createEvaluationTask(app, mock) } })
  async function retry(id: string) {
    const { rows: [job] } = await pool.query<{ id: string }>('select id from graphile_worker.jobs where key = $1', [id])
    assert.ok(job)
    const rescheduled = await workerUtils.rescheduleJobs([job.id], { runAt: new Date(Date.now() - 60000) })
    assert.equal(rescheduled.length, 1)
  }

  await t.test('異なる史料・版・OCR Runの混在拒否', async () => {
    const budgetId = await budget()
    const req = { ...fixed, budgetId, regions }
    await assert.rejects(startEvaluation(app, actorId, { ...req, sourceId: await source() }, storageRoot), /invalid_ocr_input/)
    await assert.rejects(startEvaluation(app, actorId, { ...req, inputVersion: 2, originalFileId: next.originalFileId }, storageRoot), /invalid_ocr_input/)
    await assert.rejects(startEvaluation(app, actorId, { ...req, altoId: otherRun.altoId }, storageRoot), /invalid_ocr_input/)
    await assert.rejects(startEvaluation(app, actorId, req, join(storageRoot, 'missing')), { code: 'ENOENT' })
    assert.equal((await app.query('select count(*)::int as total from siso.runs where budget_id = $1', [budgetId])).rows[0].total, 0)
  })

  await t.test('送信前記録のコミット後に許諾が失効した場合は送信しない', async () => {
    const budgetId = await budget()
    const id = await start(budgetId)
    let checks = 0
    let sends = 0
    await work(options({
      maySend: async () => ++checks === 1 ? 'synthetic-rights-v1' : false,
      call: async () => { sends++; return { unknown: true } },
    }))
    assert.equal(checks, 2)
    assert.equal(sends, 0)
    assert.deepEqual(await status(id), { status: 'failed', result: 'transfer_denied' })
    assert.deepEqual(await counts(budgetId), { reserved_cents: 0, used_cents: 0 })
    assert.deepEqual(await results(id), [])
  })

  await t.test('版固定、全状態、部分疑義と保留、IVS、1領域再評価、確認追記', async () => {
    const ocrBefore = await results(fixed.ocrRunId)
    const originalBefore = await readFile(originalPath(storageRoot, fixed.originalFileId))
    const budgetId = await budget()
    const id = await start(budgetId)
    await pool.query('update siso.sources set current_version = 2 where id = $1', [sourceId])
    await work()
    const [first] = await results(id)
    assert.equal((await status(id)).status, 'succeeded')
    assert.equal(first.adopted, false)
    assert.equal(first.body.manifest.inputVersion, 1)
    assert.match(first.body.manifest.altoHash, /^[0-9a-f]{64}$/)
    assert.equal(first.body.manifest.originalHash, createHash('sha256').update(originalBefore).digest('hex'))
    assert.deepEqual(await readFile(originalPath(storageRoot, fixed.originalFileId)), originalBefore)
    assert.deepEqual(first.body.regions.map((row: { state: string }) => row.state),
      ['evaluated', 'evaluated', 'evaluated', 'not_run', 'invalid_response'])
    assert.deepEqual(first.body.regions.slice(0, 3), findings.slice(0, 3))
    assert.equal(first.body.regions[0].findings[1].rect, undefined)
    assert.deepEqual(first.body.coverage, { targeted: 5, evaluated: 3, unreadable: 1, notRun: 1, invalid: 1 })
    const secondId = await start(budgetId, [regions[0]])
    await work()
    assert.notEqual(id, secondId)
    assert.deepEqual((await results(secondId))[0].body.regions, findings.slice(0, 1))
    const review = { regionId: 'line', findingId: 'f1', evidence: '原典を確認', judgment: 'held' as const }
    const reviewId = await recordReview(app, actorId, first.id, review)
    const newReview = await recordReview(app, actorId, first.id, { ...review, judgment: 'confirmed' })
    const { rows } = await pool.query(
      'select * from siso.artifacts where id in ($1, $2) order by seq', [reviewId, newReview],
    )
    assert.deepEqual(rows.map(row => row.body.judgment), ['held', 'confirmed'])
    assert.ok(rows.every(row => row.created_at && row.parent_artifact_id === first.id && row.edited_by === actorId && !row.run_id))
    await assert.rejects(recordReview(app, actorId, first.id, { ...review, findingId: 'absent' }), /finding_not_found/)
    assert.deepEqual(await results(id), [first])
    assert.deepEqual(await results(fixed.ocrRunId), ocrBefore)
    assert.equal((await pool.query('select current_version from siso.sources where id = $1', [sourceId])).rows[0].current_version, 2)
  })

  await t.test('許諾失効、実ペイロード、予算競合、送信前記録失敗', async () => {
    let calls = 0
    const allowed = options()
    const countSend = async (...args: Parameters<typeof allowed.call>) => { calls++; return allowed.call(...args) }
    const deniedBudget = await budget()
    const denied = await start(deniedBudget)
    await work(options({ maySend: async ({ payload }: { payload: string }) => {
      assert.deepEqual(JSON.parse(payload).regions[0], { id: 'line', text: regions[0].text, imageBase64: 'YQ==' })
      return false
    }, call: countSend }))
    assert.equal((await status(denied)).result, 'transfer_denied')
    assert.deepEqual(await counts(deniedBudget), { reserved_cents: 0, used_cents: 0 })
    assert.equal(calls, 0)

    const limited = await budget(10)
    const pair = await Promise.all([start(limited), start(limited)])
    await work(options({ call: countSend }))
    assert.deepEqual((await Promise.all(pair.map(status))).map(row => row.status).sort(), ['failed', 'succeeded'])
    assert.deepEqual(await counts(limited), { reserved_cents: 0, used_cents: 10 })
    assert.equal(calls, 1)

    const blockedBudget = await budget()
    const blocked = await start(blockedBudget)
    await pool.query("alter table siso.attempts add constraint qa06_test_record check (provider <> 'blocked@1') not valid")
    try {
      await work(options({ id: 'blocked', call: countSend }))
      assert.equal(calls, 1)
      assert.deepEqual(await counts(blockedBudget), { reserved_cents: 0, used_cents: 0 })
    } finally {
      await pool.query('alter table siso.attempts drop constraint qa06_test_record')
    }
    await retry(blocked)
    await work()
    assert.equal((await status(blocked)).status, 'succeeded')
  })

  await t.test('権限剥奪と取消の競合', async () => {
    const allowed = options()
    const denied = await start(await budget())
    await pool.query("update siso.auth_user set role = 'member' where id = $1", [actorId])
    await work(options({ call: async () => assert.fail('送信禁止') }))
    assert.equal((await status(denied)).result, 'permission_denied')
    await pool.query("update siso.auth_user set role = 'researcher' where id = $1", [actorId])

    const id = await start(await budget())
    await work(options({ call: async (...args: Parameters<typeof allowed.call>) => {
      await pool.query("update siso.auth_user set role = 'member' where id = $1", [actorId])
      return allowed.call(...args)
    } }))
    assert.equal((await status(id)).result, 'permission_revoked')
    assert.deepEqual(await results(id), [])
    await pool.query("update siso.auth_user set role = 'researcher' where id = $1", [actorId])

    const cancelled = await start(await budget())
    await work(options({ call: async (...args: Parameters<typeof allowed.call>) => {
      assert.equal(await cancelEvaluation(app, cancelled, actorId), true)
      return allowed.call(...args)
    } }))
    assert.equal((await status(cancelled)).status, 'cancelled')
    assert.deepEqual(await results(cancelled), [])
    const completed = await start(await budget())
    await work()
    assert.equal(await cancelEvaluation(app, completed, actorId), false)
    assert.equal((await results(completed)).length, 1)
  })

  await t.test('Worker停止、到達不明、成果確定失敗からの再試行', async () => {
    const budgetId = await budget()
    const id = await start(budgetId)
    let notify!: (transferId: string) => void
    const entered = new Promise<string>(resolve => { notify = resolve })
    const worker = await run({ ...settings, gracefulShutdownAbortTimeout: 100, taskList: {
      [evaluationTask]: createEvaluationTask(app, options({
        call: async (_payload: string, transferId: string, signal: AbortSignal) => {
          notify(transferId)
          await delay(10000, undefined, { signal })
          return { unknown: true }
        },
      })),
    } })
    const transferId = await entered
    await worker.stop()
    assert.deepEqual(await results(id), [])
    assert.deepEqual(await counts(budgetId), { reserved_cents: 10, used_cents: 0 })

    await retry(id)
    await work(options({ call: async () => assert.fail('再送禁止') }))
    assert.deepEqual(await counts(budgetId), { reserved_cents: 10, used_cents: 0 })

    const reconciled = options({
      call: async () => assert.fail('再送禁止'),
      reconcile: async (key: string) => {
        assert.equal(key, transferId)
        return { usageUnits: 3, result: JSON.stringify(findings) }
      },
    })
    await pool.query("alter table siso.artifacts add constraint qa06_test_finalize check (kind <> 'ocr_evaluation') not valid")
    try {
      await retry(id)
      await work(reconciled)
      assert.deepEqual(await counts(budgetId), { reserved_cents: 10, used_cents: 0 })
      assert.deepEqual(await results(id), [])
    } finally {
      await pool.query('alter table siso.artifacts drop constraint qa06_test_finalize')
    }
    await retry(id)
    await work(reconciled)
    assert.equal((await status(id)).status, 'succeeded')
    assert.equal((await results(id)).length, 1)
    assert.deepEqual(await counts(budgetId), { reserved_cents: 0, used_cents: 10 })
    assert.equal((await sent(transferId)).usage_units, 3)
    await workerUtils.addJob(evaluationTask, { runId: id })
    await work(reconciled)
    assert.equal((await results(id)).length, 1)
    assert.deepEqual(await counts(budgetId), { reserved_cents: 0, used_cents: 10 })
  })
})
