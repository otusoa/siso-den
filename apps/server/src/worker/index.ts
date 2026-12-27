import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { makeWorkerUtils, run } from 'graphile-worker'
import { Pool } from 'pg'
import { getOcrConfig } from '../ocr/config.ts'
import { createOcrTask } from './ocr-task.ts'
import { createEvaluationTask } from './evaluation-task.ts'
import { createLocalEvaluationMock } from './evaluation-mock.ts'
import { createWorkerRealBoundary } from '../evaluation/providers/bridge.ts'
import type { ProviderKind } from '../evaluation/providers/types.ts'

// 製品 OCR Worker の起動エントリ。
// 実行方法: node --env-file-if-exists=.env apps/server/src/worker/index.ts
const connectionString = process.env.SISO_WORKER_DATABASE_URL ?? process.env.SISO_DATABASE_URL
const storageRoot = process.env.SISO_STORAGE_ROOT

if (!connectionString || !storageRoot) {
  console.error('OCR Worker の起動には SISO_DATABASE_URL（または SISO_WORKER_DATABASE_URL）と SISO_STORAGE_ROOT が必要です')
  process.exit(1)
}

const schema = process.env.SISO_WORKER_SCHEMA ?? 'graphile_worker'
const concurrency = Number(process.env.SISO_WORKER_CONCURRENCY ?? 1)
// Graphile 本体の接続（schema 権限を持つロール）と、Task 内の業務SQL接続（siso_app 等の最小権限ロール）を分けられるようにする
const taskConnectionString = process.env.SISO_WORKER_TASK_DATABASE_URL ?? connectionString
const taskPool = new Pool({ connectionString: taskConnectionString, max: 4, connectionTimeoutMillis: 3000 })
taskPool.on('error', () => console.error('OCR Worker の待機中DB接続が切断されました'))
const config = getOcrConfig()

function createEvaluationBoundaryFromEnv(pool: Pool) {
  const raw = process.env.SISO_EVALUATION_PROVIDER
  if (raw === 'moonshot' || raw === 'qwen' || raw === 'gemini') {
    console.log(`評価Workerに実Provider境界を設定しました: ${raw}（許可・予算・課金源のガード有効）`)
    return createWorkerRealBoundary(raw as ProviderKind, pool)
  }
  return createLocalEvaluationMock()
}

// graphile_worker スキーマのマイグレーションと、SECURITY DEFINER の登録関数を適用する
if (process.env.SISO_WORKER_APPLY_MIGRATIONS !== 'false') {
  const utils = await makeWorkerUtils({ connectionString, schema })
  try {
    await utils.migrate()
  } finally {
    await utils.release()
  }
  const sqlPath = fileURLToPath(new URL('../db/register-ocr-job.sql', import.meta.url))
  const sql = await readFile(sqlPath, 'utf8')
  await taskPool.query(sql)
}

const runner = await run({
  connectionString,
  schema,
  concurrency: Number.isInteger(concurrency) && concurrency >= 1 ? concurrency : 1,
  pollInterval: 500,
  noHandleSignals: true,
  // INT-T04 で確認された通常停止時のジョブ残存防止設定
  preset: { worker: { completeJobBatchDelay: 0 } },
  taskList: {
    'ocr:run': createOcrTask({ pool: taskPool, storageRoot, config }),
    // 既定は外部通信しないローカルモック。SISO_EVALUATION_PROVIDER に moonshot/qwen/gemini を明示し、
    // かつ SISO_EVALUATION_REAL_SEND_ENABLED=true と許可ソースIDが設定された場合のみ実Provider通信を行う（Fail-Closed）。
    'ocr:evaluate': createEvaluationTask({
      pool: taskPool,
      mock: createEvaluationBoundaryFromEnv(taskPool),
    }),
  },
})

console.log('OCR Worker を起動しました（task: ocr:run, ocr:evaluate）')
let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  // 実行中 Task への abortSignal は Graphile が停止処理で発火する。
  // このとき Run は cancelled にせずジョブの再試行に委譲する。
  await runner.stop().catch(() => {})
  await taskPool.end().catch(() => {})
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
