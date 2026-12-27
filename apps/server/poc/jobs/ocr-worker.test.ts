import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { makeWorkerUtils, run, runOnce, type Task } from 'graphile-worker'
import { Pool } from 'pg'
import { runOcrSubprocess } from './ocr-subprocess.ts'

const connectionString = process.env.SISO_POC_QUEUE09_DB_URL
const python = process.env.SISO_POC_QUEUE09_PYTHON ?? 'python3'
const makeImage = [
  'from PIL import Image, ImageDraw, ImageFont',
  'import sys',
  'page = Image.new("RGB", (1050, 800), "white")',
  'font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 54)',
  'ImageDraw.Draw(page).text((90, 100), "OCR queue test\\nSecond line", font=font, fill="black")',
  'page.save(sys.argv[1])',
].join('\n')

const runEngine = [
  'import os, pathlib, sys, time',
  'import cli, onnxruntime as ort',
  'marker = pathlib.Path(sys.argv.pop(1))',
  'pause = sys.argv.pop(1) == "pause"',
  'original = ort.InferenceSession.run',
  'def traced(session, *args, **kwargs):',
  '    result = original(session, *args, **kwargs)',
  '    if not marker.exists():',
  '        marker.write_text(str(os.getpid()), encoding="ascii")',
  '        if pause:',
  '            # 実推論を一度終えた直後で停止し、Worker起因の取消を待つ。',
  '            time.sleep(90)',
  '    return result',
  'ort.InferenceSession.run = traced',
  'cli.main()',
].join('\n')

async function readEnginePid(path: string) {
  for (let attempt = 0; attempt < 900; attempt++) {
    try {
      const value = (await readFile(path, 'utf8')).trim()
      if (/^[1-9]\d*$/.test(value)) return Number(value)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await delay(100)
  }
  throw new Error('NDLOCR-Liteの推論完了を観測できませんでした')
}

test('実NDLOCR-Liteの成功だけを確定し、Worker停止後は成果を残さない', {
  skip: process.platform !== 'linux' || !connectionString,
  timeout: 210000,
}, async (t) => {
  assert.ok(connectionString)
  assert.equal(new URL(connectionString).pathname, '/siso_queue09_poc', '検証専用DBが必要です')
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 3000 })
  t.after(() => pool.end())
  const settings = {
    connectionString,
    schema: 'graphile_worker_queue09_ocr',
    preset: { worker: { completeJobBatchDelay: 0, gracefulShutdownAbortTimeout: 50 } },
  }
  const queue = await makeWorkerUtils(settings)
  t.after(() => queue.release())
  await queue.migrate()
  await pool.query(`
    create schema queue09_evidence;
    create table queue09_evidence.runs (
      id text primary key,
      status text not null check (status in ('pending', 'running', 'succeeded', 'cancelled'))
    );
    create table queue09_evidence.artifacts (
      run_id text primary key references queue09_evidence.runs(id),
      body jsonb not null
    );
    insert into queue09_evidence.runs values ('complete', 'pending'), ('cancel', 'pending');
  `)

  const sandbox = await mkdtemp(join(tmpdir(), 'siso-queue09-worker-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  const image = join(sandbox, 'source.png')
  const processOptions = { timeoutMs: 100000, graceMs: 150, maxOutputBytes: 256 * 1024 }
  const prepared = await runOcrSubprocess(python, ['-c', makeImage, image], processOptions)
  assert.equal(prepared.status, 'succeeded')
  const marker = join(sandbox, 'engine-ready')
  const cancelledOutput = join(sandbox, 'cancel')

  const ocr: Task = async (payload, helpers) => {
    const runId = (payload as { runId?: unknown }).runId
    assert.ok(runId === 'complete' || runId === 'cancel')
    const output = join(sandbox, runId)
    await mkdir(output)
    try {
      const claimed = await helpers.query(
        "update queue09_evidence.runs set status='running' where id=$1 and status='pending' returning id",
        [runId],
      )
      assert.equal(claimed.rowCount, 1)
      const result = await runOcrSubprocess(python, [
        '-c', runEngine, runId === 'cancel' ? marker : join(sandbox, 'complete-ready'),
        runId === 'cancel' ? 'pause' : 'continue', '--device', 'cpu', '--sourceimg', image, '--output', output,
      ], { ...processOptions, signal: helpers.abortSignal })
      if (result.status === 'cancelled' || helpers.abortSignal.aborted) {
        await helpers.query("update queue09_evidence.runs set status='cancelled' where id=$1 and status='running'", [runId])
        return
      }
      assert.equal(result.status, 'succeeded')
      const body = await readFile(join(output, 'source.json'), 'utf8')
      const decoded = JSON.parse(body)
      assert.ok(Array.isArray(decoded.contents) && decoded.contents.flat(Infinity).length > 0)
      const saved = await helpers.query(`
        with completed as (
          update queue09_evidence.runs set status='succeeded' where id=$1 and status='running' returning id
        )
        insert into queue09_evidence.artifacts select id, $2::jsonb from completed
      `, [runId, body])
      assert.equal(saved.rowCount, 1)
    } finally {
      await rm(output, { recursive: true, force: true })
    }
  }

  const finished = await queue.addJob('poc_ocr', { runId: 'complete' }, { maxAttempts: 1 })
  await runOnce({ ...settings, taskList: { poc_ocr: ocr } })
  assert.equal((await pool.query('select status from queue09_evidence.runs where id=$1', ['complete'])).rows[0].status, 'succeeded')
  assert.equal((await pool.query('select run_id from queue09_evidence.artifacts')).rows[0].run_id, 'complete')

  const cancelled = await queue.addJob('poc_ocr', { runId: 'cancel' }, { maxAttempts: 1 })
  const worker = await run({ ...settings, concurrency: 1, noHandleSignals: true, taskList: { poc_ocr: ocr } })
  let stopped = false
  try {
    const pid = await readEnginePid(marker)
    const started = performance.now()
    await worker.stop()
    stopped = true
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    await assert.rejects(stat(cancelledOutput), { code: 'ENOENT' })
    assert.equal((await pool.query('select status from queue09_evidence.runs where id=$1', ['cancel'])).rows[0].status, 'cancelled')
    assert.deepEqual((await pool.query('select run_id from queue09_evidence.artifacts')).rows, [{ run_id: 'complete' }])
    assert.deepEqual((await pool.query(
      'select id from graphile_worker_queue09_ocr.jobs where id in ($1, $2)', [finished.id, cancelled.id],
    )).rows, [])
    t.diagnostic(`初回推論後にWorker停止を要求してから子プロセスと成果の照合完了まで ${Math.round(performance.now() - started)}ms`)
  } finally {
    if (!stopped) await worker.stop()
  }
})
