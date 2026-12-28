import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { makeWorkerUtils, run } from 'graphile-worker'
import { Pool } from 'pg'
import { getOcrConfig } from '../ocr/config.ts'
import { createOcrTask } from './ocr-task.ts'
import { createEvaluationTask } from './evaluation-task.ts'
import { createLocalEvaluationMock, isLocalEvaluationMockEnabled } from './evaluation-mock.ts'
import { createC2ReapLeasesTask, createC2TransferTask } from '../c2/worker.ts'
import { createTranslationTask, recoverExhaustedTranslations } from './translation-task.ts'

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
  // C2専用の登録関数（register-c2-job.sql）はC1関数を変更せず追加する
  const c2SqlPath = fileURLToPath(new URL('../db/register-c2-job.sql', import.meta.url))
  await taskPool.query(await readFile(c2SqlPath, 'utf8'))
}

// C1の製品Workerでは評価の実行系をローカルモック固定とし、SISO_EVALUATION_PROVIDER 等の実Provider設定は読まない。
// モック無効時も OCR Task のため Worker 自体は起動し、評価 Run だけを送信直前に拒否する（外部フォールバックなし）。
if (isLocalEvaluationMockEnabled()) {
  console.log('評価Worker: ローカルモック固定で起動します（SISO_EVALUATION_MOCK_ENABLED=true、外部Provider通信なし）')
} else {
  console.warn(
    '評価Worker: SISO_EVALUATION_MOCK_ENABLED=true が未設定のため、評価Runは送信直前に transfer_denied で拒否されます'
    + '（外部Providerへのフォールバックなし・課金0）。ローカルモック評価を行う場合は SISO_EVALUATION_MOCK_ENABLED=true を設定してください',
  )
}

const runner = await run({
  connectionString,
  schema,
  concurrency: Number.isInteger(concurrency) && concurrency >= 1 ? concurrency : 1,
  pollInterval: 500,
  noHandleSignals: true,
  // INT-T04 で確認された通常停止時のジョブ残存防止設定
  preset: { worker: { completeJobBatchDelay: 0 } },
  // C2の期限切れleaseを1分ごとに回収する既存Graphile cron（jobKeyで重複起動を1件に抑制。HTTP送信は行わない）
  crontab: '* * * * * c2:reap-leases ?jobKey=c2-reap-leases\n* * * * * translation:recover ?jobKey=translation-recover',
  taskList: {
    'translation:run': createTranslationTask(taskPool),
    'translation:recover': async () => { await recoverExhaustedTranslations(taskPool) },
    'ocr:run': createOcrTask({ pool: taskPool, storageRoot, config }),
    // C1の製品Workerでは、評価を外部通信しないローカルモックに固定する。
    'ocr:evaluate': createEvaluationTask({
      pool: taskPool,
      mock: createLocalEvaluationMock(),
    }),
    // C2専用Task 'c2:transfer'：物理接続先は 127.0.0.1 のローカルstub限定・ダミーBearer固定。実Provider接続経路は持たない。
    'c2:transfer': createC2TransferTask({ pool: taskPool, storageRoot }),
    'c2:reap-leases': createC2ReapLeasesTask({ pool: taskPool }),
  },
})

console.log('OCR Worker を起動しました（task: ocr:run, ocr:evaluate, c2:transfer [C2はローカルstub専用]）')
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
