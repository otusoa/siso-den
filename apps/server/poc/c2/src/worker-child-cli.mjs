import { Pool } from 'pg'
import { processRun } from './c2-worker.mjs'

// 別プロセスのPoC Worker実行用CLI：argv = [runId, debugMode, timeoutMs, stubIp]
// debugMode: 'none' | 'pause_after_dispatch_commit' （外部からSIGKILLを送るための一時停止）
const [runId, debugMode = 'none', timeoutMsStr = '8000', stubIp] = process.argv.slice(2)
const pool = new Pool({ connectionString: process.env.C2_APP_DB_URL, max: 4 })
const apiKey = process.env.C2_DUMMY_BEARER

// pause用：guardではなくprocessRun後ではなく、明示debugCrashAfterとは別に子プロセスへシグナルを外部から送るための準備
// ここではprocessRun内のdebugCrashAfterは使わず、dispatch_started commit直後に外部killできるよう専用フックを挟まず実行する
// -> dispatch_started後のsocket前killはdriverがprocessRunのdebugCrashAfter='after_dispatch_commit_before_socket'（自殺SIGKILL）と
//    pause+外部SIGKILLの2方式で検証する。
let debugCrashAfter = undefined
if (debugMode === 'self_kill_after_pre_record') debugCrashAfter = 'after_pre_record_commit'
if (debugMode === 'self_kill_after_dispatch') debugCrashAfter = 'after_dispatch_commit_before_socket'
if (debugMode === 'self_kill_after_response') debugCrashAfter = 'after_http_response_before_settle'

try {
  const res = await processRun({
    pool, runId, apiKey, timeoutMs: Number(timeoutMsStr),
    resolver: async () => [stubIp],
    transport: { stubIp, stubPort: 8080, dnsPolicy: 'poc-stub-pin', allowedStubIps: [stubIp] },
    debugCrashAfter,
  })
  // pool.end()の待機で子プロセスが滞留しないよう、出力flush後に明示終了して接続をOS側で閉じる
  process.stdout.write(`${JSON.stringify(res)}\n`, () => process.exit(0))
} catch (e) {
  console.error('child worker error', e.message)
  process.exit(2)
}
