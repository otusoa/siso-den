// 画像Run・Worker停止相当のabort中断と再試行のTask単体検証（外部Worker不要・siso_app接続）
// 実行: node --env-file=.env test/ocr-worker-cases.mjs
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createOcrTask } from '../apps/server/src/worker/ocr-task.ts'
import { getOcrConfig } from '../apps/server/src/ocr/config.ts'

const require = createRequire(join(process.cwd(), 'apps/server/package.json'))
const { Pool } = require('pg')

// Task の業務SQLはアプリと同じ siso_app ロールの接続URLで実行する
const pool = new Pool({ connectionString: process.env.SISO_DATABASE_URL, max: 4 })
const storageRoot = process.env.SISO_STORAGE_ROOT
const config = getOcrConfig()
const task = createOcrTask({ pool, storageRoot, config })

const ownerId = (await pool.query("select id from siso.auth_user where role='owner' and stopped=false limit 1")).rows[0].id

// 1. 画像入力の正常Run（原典は既にアップロード済みのPNGを再利用）
const imgOrig = (await pool.query("select * from siso.original_files where mime_type='image/png' order by created_at desc limit 1")).rows[0]
assert.ok(imgOrig, 'アップロード済みのPNG原典が必要です')
const imgRunId = (await pool.query(
  "insert into siso.runs (kind, source_id, input_version, original_file_id, status, created_by) values ('ocr',$1,1,$2,'pending',$3) returning id",
  [imgOrig.source_id, imgOrig.id, ownerId],
)).rows[0].id
await task({ runId: imgRunId }, { logger: { warn: console.warn }, abortSignal: new AbortController().signal })
const imgRun = (await pool.query('select status from siso.runs where id=$1', [imgRunId])).rows[0]
assert.equal(imgRun.status, 'succeeded')
const imgArts = (await pool.query('select kind, body from siso.artifacts where run_id=$1', [imgRunId])).rows
assert.equal(imgArts.length, 2)
assert.ok(imgArts.some((a) => a.kind === 'ocr_alto' && a.body.pages[0].lineCount >= 1))
console.log('画像入力Run OK:', JSON.stringify({ status: imgRun.status, lines: imgArts.find((a) => a.kind === 'ocr_alto').body.pages[0].lineCount }))

// 2. Worker停止に相当する abortSignal 中断 → Runを確定させず再試行で成果1組だけ確定する
const pdfOrig = (await pool.query("select * from siso.original_files where mime_type='application/pdf' order by created_at desc limit 1")).rows[0]
const runId = (await pool.query(
  "insert into siso.runs (kind, source_id, input_version, original_file_id, page_from, page_to, status, created_by) values ('ocr',$1,1,$2,40,42,'pending',$3) returning id",
  [pdfOrig.source_id, pdfOrig.id, ownerId],
)).rows[0].id

const controller = new AbortController()
const first = task({ runId }, { logger: { warn: console.warn }, abortSignal: controller.signal })
setTimeout(() => controller.abort(), 5000)
let abortedErr
try { await first } catch (error) { abortedErr = error }
assert.ok(abortedErr, '中断されたTaskはGraphileへエラーを返して再試行に委ねる必要がある')
const midStatus = (await pool.query('select status from siso.runs where id=$1', [runId])).rows[0].status
assert.equal(midStatus, 'running', 'Worker停止中断では Run を cancelled/failed にしない')
const midArts = Number((await pool.query('select count(*)::int as c from siso.artifacts where run_id=$1', [runId])).rows[0].c)
assert.equal(midArts, 0, '中断試行では成果を確定しない')

// 再試行（新しい abortSignal）
await task({ runId }, { logger: { warn: console.warn }, abortSignal: new AbortController().signal })
const finalRun = (await pool.query('select status from siso.runs where id=$1', [runId])).rows[0]
const finalArts = (await pool.query('select kind from siso.artifacts where run_id=$1', [runId])).rows
const attempts = (await pool.query('select seq, outcome, result from siso.attempts where run_id=$1 order by seq', [runId])).rows
assert.equal(finalRun.status, 'succeeded')
assert.equal(finalArts.length, 2, '再試行後の成果は1組（2件）のみ')
assert.deepEqual(attempts.map((a) => [a.seq, a.outcome, a.result]), [
  [1, 'unknown', 'worker_shutdown'],
  [2, 'succeeded', null],
])
console.log('Worker停止中断→再試行 OK:', JSON.stringify({ finalRun, attempts, artifactCount: finalArts.length }))
await pool.end()
