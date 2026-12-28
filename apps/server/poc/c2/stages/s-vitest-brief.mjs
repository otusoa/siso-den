import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { saveEvidence, readEvidence } from '../src/lib.mjs'

// C2-PoC-10 簡潔検証ドライバ（本題へ戻るため1バッチで実測して保存する）
const repo = '/mnt/host/c/Users/otuso/pull-request/siso-den'
const c2Root = `${repo}/apps/server/poc/c2`
const vitestBin = '/vitest/node_modules/vitest/vitest.mjs'
let cfgSeq = 0
const writeCfg = (include, extra = {}) => {
  const p = `/tmp/vt-cfg-${process.pid}-${++cfgSeq}.mjs`
  fs.writeFileSync(p, 'export default ' + JSON.stringify({
    root: c2Root, cacheDir: `/tmp/vt-cache-${process.pid}-${cfgSeq}`,
    server: { fs: { allow: [repo, '/vitest'] } },
    test: { include, pool: 'forks', fsModuleCache: false, testTimeout: 30000, hookTimeout: 30000, ...extra },
  }) + '\n')
  return p
}
const runVitest = (include, extra = {}, envExtra = {}) => {
  const cfg = writeCfg(include, extra)
  const t0 = performance.now()
  const r = spawnSync(process.execPath, [vitestBin, 'run', '--config', cfg], { encoding: 'utf8', env: { ...process.env, ...envExtra } })
  const wallMs = Math.round(performance.now() - t0)
  const out = `${r.stdout || ''}\n${r.stderr || ''}`.replace(/\u001b\[[0-9;]*m/g, '')
  fs.unlinkSync(cfg)
  return { exitCode: r.status, wallMs, outputTail: out.split('\n').filter(Boolean).slice(-12).join('\n'), output: out }
}
const mean = (a) => Math.round(a.reduce((s, x) => s + x, 0) / a.length)

// 1) Unit（Vitestネイティブ）
const unit = runVitest(['tests-vitest/unit/**/*.test.mjs'], { fileParallelism: true, maxWorkers: 4 })
// 2) DB Integration（並列ファイル＋競合試験、afterAll後の行残存ゼロ確認）
const integ = runVitest(['tests-vitest/integration/**/*.test.mjs'], { fileParallelism: true, maxWorkers: 2 })
const pool = new Pool({ connectionString: process.env.C2_ADMIN_DB_URL })
const leftover = (await pool.query(`select count(*)::int as c from c2_poc.vitest_probe_runs where namespace like 'vitest-%'`)).rows[0].c
// 3) 意図的失敗でもafterAll cleanupが走るか（期待exit=1）
const probeNs = `failprobe-${randomUUID().slice(0, 8)}`
const failCleanup = runVitest(['tests-vitest/diagnostics/db-fail-cleanup.test.mjs'], {}, { VITEST_PROBE_NS: probeNs })
const cleanupRows = (await pool.query(`select namespace, marker from c2_poc.vitest_probe_runs where namespace in ($1,$2)`, [probeNs, `cleanup-log:${probeNs}`])).rows
await pool.end()
// 4) 失敗時diff診断性
const diag = runVitest(['tests-vitest/diagnostics/fail-probe.test.mjs'])
// 5) ファイル並列 vs 直列（簡易1回ずつ）
const par = runVitest(['tests-vitest/parallel-probe/*.test.mjs'], { fileParallelism: true, maxWorkers: 2 })
const ser = runVitest(['tests-vitest/parallel-probe/*.test.mjs'], { fileParallelism: false, maxWorkers: 1 })
// 6) 代表node:testとVitest移行の時間比較（コンテナ内・各3回）
const nodeTimes = []
for (let i = 0; i < 3; i++) {
  const t0 = performance.now()
  const r = spawnSync(process.execPath, ['--test', `${repo}/apps/server/src/evaluation/providers/qa10-metrics.test.ts`, `${repo}/apps/server/src/evaluation/providers/qa10-prompt.test.ts`], { encoding: 'utf8' })
  nodeTimes.push(Math.round(performance.now() - t0))
  if (r.status !== 0) throw new Error(`node --test基準が失敗: ${r.stderr}`)
}
const vitTimes = [], vitRuns = []
for (let i = 0; i < 3; i++) { const r = runVitest(['tests-vitest/migrated/qa10-migrated.test.mjs']); vitTimes.push(r.wallMs); vitRuns.push(r) }

const compatPkg = JSON.parse(fs.readFileSync('/vitest/node_modules/vitest/package.json', 'utf8'))
const vitePkg = JSON.parse(fs.readFileSync('/vitest/node_modules/vite/package.json', 'utf8'))
const checks = {
  unitPass: unit.exitCode === 0,
  integrationPassAndCleanedUp: integ.exitCode === 0 && leftover === 0,
  failureStillRunsAfterAllCleanup: failCleanup.exitCode !== 0 && cleanupRows.some((r) => r.marker === 'cleanup-ran') && !cleanupRows.some((r) => r.marker === 'before-fail'),
  failureDiffDiagnosticPresent: diag.exitCode !== 0 && (diag.output.includes('- Expected') || diag.output.includes('- Expected value') || diag.output.includes('Expected')),
  parallelFasterThanSerial: par.exitCode === 0 && ser.exitCode === 0 && par.wallMs < ser.wallMs,
  migratedVitestPass: vitRuns.every((r) => r.exitCode === 0),
}
const pass = Object.values(checks).every(Boolean)
const s4 = readEvidence('S4')
await saveEvidence('C2-PoC-10-container', {
  gitHead: s4.gitHead,
  versions: { vitest: compatPkg.version, vite: vitePkg.version, node: process.version, vitestPeerVite: compatPkg.peerDependencies.vite, vitestEnginesNode: compatPkg.engines.node },
  timingsMs: { nodeTest3Runs: nodeTimes, nodeTestMean: mean(nodeTimes), vitestMigrated3Runs: vitTimes, vitestMigratedMean: mean(vitTimes), parallelProbeWall: par.wallMs, serialProbeWall: ser.wallMs, unitWall: unit.wallMs, integrationWall: integ.wallMs },
  diagnosticSample: diag.outputTail,
  cleanupProbeRows: cleanupRows,
  checks,
  verdict: pass ? 'pass' : 'fail',
})
console.log(JSON.stringify({ stage: 'C2-PoC-10-container', verdict: pass ? 'pass' : 'fail', checks, timings: { nodeTestMean: mean(nodeTimes), vitestMigratedMean: mean(vitTimes), parallelProbeWall: par.wallMs, serialProbeWall: ser.wallMs } }, null, 2))
process.exit(pass ? 0 : 1)
