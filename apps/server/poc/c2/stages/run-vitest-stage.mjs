import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { readEvidence, saveEvidence } from '../src/lib.mjs'

// 使い方: node run-vitest-stage.mjs <StageID> <include相対glob> <priorStage> <fileParallelism true|false> <pocLabel>
const [stage, includeGlob, priorStage, fileParallelBool, pocLabel] = process.argv.slice(2)
const repo = '/mnt/host/c/Users/otuso/pull-request/siso-den'
const c2Root = `${repo}/apps/server/poc/c2`
const prior = readEvidence(priorStage)
if (prior.verdict !== 'pass') { console.error(`prior ${priorStage} not pass`); process.exit(2) }

// 実行時点でexternal egressが遮断されていることも再確認
const defaultRoutes = fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1).filter(Boolean).filter((l) => l.trim().split(/\s+/)[1] === '00000000').length
if (defaultRoutes !== 0) { console.error('egress default route detected; aborting'); process.exit(3) }

const stubStats = async (port) => {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fetch(`http://stub:8080/__control/stats${port ? `?localPort=${port}` : ''}`, { headers: { connection: 'close' } }).then((r) => r.json())
    } catch (e) {
      if (attempt === 2) throw e
    }
  }
}
const before = { all: (await stubStats()).total, p8080: (await stubStats(8080)).total, p8081: (await stubStats(8081)).total }

const metricsDir = `/tmp/metrics-${stage}`
fs.rmSync(metricsDir, { recursive: true, force: true })
fs.mkdirSync(metricsDir, { recursive: true })

const cfgPath = `/tmp/vitest-stage-${stage}.mjs`
const reportPath = `/tmp/vitest-stage-${stage}.json`
fs.writeFileSync(cfgPath, 'export default ' + JSON.stringify({
  root: c2Root,
  cacheDir: `/tmp/vitest-cache-${stage}`,
  logLevel: 'warn',
  server: { fs: { allow: [repo, '/vitest'] } },
  test: {
    include: [includeGlob], pool: 'forks', fsModuleCache: false,
    fileParallelism: fileParallelBool === 'true', maxWorkers: 3,
    testTimeout: 60_000, hookTimeout: 60_000,
  },
}) + '\n')

const t0 = performance.now()
const r = spawnSync(process.execPath, ['/vitest/node_modules/vitest/vitest.mjs', 'run', '--config', cfgPath, '--reporter=json', '--outputFile', reportPath], {
  encoding: 'utf8', env: { ...process.env, C2_METRICS_DIR: metricsDir }, maxBuffer: 32 * 1024 * 1024,
})
const wallMs = Math.round(performance.now() - t0)

let report = null
try { report = JSON.parse(fs.readFileSync(reportPath, 'utf8')) } catch {}
const after = { all: (await stubStats()).total, p8080: (await stubStats(8080)).total, p8081: (await stubStats(8081)).total }

const tests = []
if (report?.testResults) {
  for (const suite of report.testResults) {
    for (const a of suite.assertionResults || []) {
      tests.push({ name: a.fullName || a.title, status: a.status, durationMs: a.duration, failureMessages: (a.failureMessages || []).map((m) => m.split('\n').slice(0, 6).join(' | ')).slice(0, 2) })
    }
  }
}
const metrics = fs.existsSync(metricsDir) ? fs.readdirSync(metricsDir).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(fs.readFileSync(`${metricsDir}/${f}`, 'utf8'))) : []

const failedCount = report ? (report.numFailedTests ?? tests.filter((t) => t.status === 'failed').length) : -1
const failedSuites = report?.numFailedTestSuites ?? 0
const total = report?.numTotalTests ?? tests.length
const pass = r.status === 0 && report?.success !== false && failedCount === 0 && failedSuites === 0 && total > 0

await saveEvidence(stage, {
  stageId: stage,
  timestamp: new Date().toISOString(),
  gitHead: prior.gitHead,
  pocLabel,
  runner: 'vitest@5.1.2（isolated .dataからread-onlyマウント・internal Docker network内で実行）',
  commands: [`docker compose exec -T worker node .../run-vitest-stage.mjs ${stage} ${includeGlob}`],
  includeGlob, fileParallelism: fileParallelBool === 'true',
  wallTimeMs: wallMs,
  fixtureIds: (metrics.map((m) => m.value?.fixtureId).filter(Boolean)),
  expected: { testsPassAll: true, denyStubDeltaZeroOnDenyCases: true, externalEgressBlocked: true },
  actual: {
    total, passed: report?.numPassedTests, failed: failedCount, skipped: report?.numPendingTests ?? report?.numTodoTests ?? 0,
    vitestExitCode: r.status,
    stubCounts: { before, after, deltaAll: after.all - before.all, deltaPrimary8080: after.p8080 - before.p8080, deltaSecondary8081: after.p8081 - before.p8081 },
    egressCheckAtRunStart: { defaultIpv4Routes: defaultRoutes, blocked: true },
  },
  tests,
  metrics,
  rawVitestTail: `${(r.stdout || '').slice(-600)}\n${(r.stderr || '').slice(-900)}`,
  verdict: pass ? 'pass' : 'fail',
  proceedToNextStage: pass,
})
console.log(JSON.stringify({ stage, verdict: pass ? 'pass' : 'fail', total, passed: report?.numPassedTests, failed: failedCount, failedSuites, wallMs, stubDelta8080: after.p8080 - before.p8080, stubDelta8081: after.p8081 - before.p8081, failures: tests.filter((t) => t.status !== 'passed' && t.status !== 'pending').map((t) => ({ name: t.name, msg: t.failureMessages })) }, null, 2))
process.exit(pass ? 0 : 1)
