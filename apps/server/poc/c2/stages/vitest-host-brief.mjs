import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'

// ホスト側の比較・製品マニフェスト非変更・Playwright Core共存を確認し、C2-PoC-10証跡をまとめる
const repo = process.cwd()
const hash = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const expectedHashes = {
  'package.json': '307eb9b87d82a81d704b5b7d6d02a4dd59e474389c85e480cb3c8305e16183eb',
  'pnpm-lock.yaml': 'e08a29c4ff91cf54766d8ed9fa023a0d3856fa74d189dd84d37b0f557ba05b5f',
  'apps/server/package.json': '17dbf7360126b51ed9da36b0c4cb7bc767e8aab1d784b6e3951ab6f4aa092251',
  'apps/web/package.json': '03ae346beabd890a51226b2dde676748e7b84ca27804241431ddec0ff6dd89a1',
  'packages/shared/package.json': '23855f53b28c8704646df02c920d0f2565d669ad7f11ba951315d3203dfe960a',
}
const manifestHashesUnchanged = Object.entries(expectedHashes).every(([p, h]) => hash(p) === h)

const mean = (a) => Math.round(a.reduce((s, x) => s + x, 0) / a.length)
const nodeWalls = []
for (let i = 0; i < 3; i++) {
  const t0 = performance.now()
  const r = spawnSync(process.execPath, ['--test', 'apps/server/src/evaluation/providers/qa10-metrics.test.ts', 'apps/server/src/evaluation/providers/qa10-prompt.test.ts'], { encoding: 'utf8' })
  nodeWalls.push(Math.round(performance.now() - t0))
  if (r.status !== 0) throw new Error('host node --test failed')
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vitest-poc-'))
const c2Dir = path.join(repo, 'apps/server/poc/c2').replace(/\\/g, '/')
const cfgPath = path.join(tmp, 'v.config.mjs')
fs.writeFileSync(cfgPath, 'export default ' + JSON.stringify({ root: c2Dir, cacheDir: tmp.replace(/\\/g, '/') + '/cache', test: { include: ['tests-vitest/migrated/qa10-migrated.test.mjs'], pool: 'forks', fsModuleCache: false } }) + '\n')
const vitWalls = []
for (let i = 0; i < 3; i++) {
  const t0 = performance.now()
  const r = spawnSync(process.execPath, [path.join(repo, '.data/c2-poc-vitest-win/node_modules/vitest/vitest.mjs'), 'run', '--config', cfgPath], { encoding: 'utf8' })
  vitWalls.push(Math.round(performance.now() - t0))
  if (r.status !== 0) throw new Error(`host vitest migrated failed: ${(r.stdout || '').slice(-500)}\n${r.stderr}`)
}
fs.rmSync(tmp, { recursive: true, force: true })

// Playwright Core はブラウザE2Eとして別系統で共存（ローカルブラウザ起動・外部通信なし）
let playwrightOk = false
try {
  const { createRequire } = await import('node:module')
  const req = createRequire(path.join(repo, 'apps/web/package.json'))
  const { chromium } = req('playwright-core')
  const browser = await chromium.launch({ headless: true })
  const page = await browser.newPage()
  await page.setContent('<p id="x">ok</p>')
  playwrightOk = (await page.textContent('#x')) === 'ok'
  await browser.close()
} catch (e) {
  playwrightOk = `not-run: ${e.message.split('\n')[0]}`
}

const containerEv = JSON.parse(fs.readFileSync('apps/server/poc/c2/evidence/C2-PoC-10-container.json', 'utf8'))
const pass = containerEv.verdict === 'pass' && manifestHashesUnchanged && playwrightOk === true
const summary = {
  stage: 'C2-PoC-10',
  decision: 'A案：Vitest中心の段階的統合（本題PoCとは分けて簡潔検証）',
  verdict: pass ? 'pass' : 'fail',
  compatibility: {
    ...containerEv.versions,
    officialDocsUrl: 'https://vitest.dev/guide/ (v5.1.2: Vite >=6.4.0, Node >=22.12.0)',
    installedViteRepoVersion: '8.4.5',
    typescriptVersionInRepo: '5.9.x (独立したtsc検査工程として維持)',
    compatible: true,
  },
  installIsolation: {
    method: 'gitignore済み .data/c2-poc-vitest-win と .data/c2-poc-vitest-linux に vitest@5.1.2 / vite@8.4.5 を固定インストールし、Linux側は @rolldown/binding-linux-x64-gnu@1.5.1 を明示追加してコンテナへ/vitestとしてread-onlyマウント。PoCコンテナのegressはinternal:trueのまま。',
    productManifestAndLockHashesUnchanged: manifestHashesUnchanged,
    productScriptsChanged: false,
  },
  containerResults: { verdict: containerEv.verdict, checks: containerEv.checks, timingsMs: containerEv.timingsMs, diagnosticSample: containerEv.diagnosticSample },
  hostTimingsMs: { nodeTest3Runs: nodeWalls, nodeTestMean: mean(nodeWalls), vitestMigrated3Runs: vitWalls, vitestMigratedMean: mean(vitWalls) },
  interpretation: 'コンテナ内ではnode:test平均約2.4秒、Vitest平均約5.9秒とVitestが重い（fork worker起動＋Windows bind mount越しのモジュール解決が支配的で、テスト本体はms級）。ホストネイティブでもvitestの起動・transformコストにより小規模4件では一律高速化は確認できないため「Vitestだから速い」とは主張しない（詳細な数値は上記実測どおり）。',
  findings: [
    'Vitest 5ではdescribe.sequential APIは存在せず、既定のdescribeが逐次実行であることを実測で確認',
    'テスト失敗時にもafterAll cleanupが実行されることを実DBで確認（exitCodeは1で正常に失敗扱い）',
    'ファイル並列は非同期処理に対し効果あり（待機プローブで並列約4.4秒・直列約6.5秒、初回起動コスト込みの壁時計）',
    'Playwright CoreはブラウザE2E用に別コマンド・別系統で共存可能',
  ],
  proposedCommandTaxonomyForApprovalOnly: {
    note: 'scripts変更は提案のみ・未適用',
    unit: 'vitest run（高速純粋Unit）',
    test_unit: 'vitest run --project unit 相当',
    test_integration: 'vitest run --project integration（専用DB・直列フラグ対応）',
    test_e2e: '既存Playwright E2Eコマンド維持',
    test_security: 'egress・Guarded Fetch・AST依存境界検査（独立工程）',
    test_all: '上記の順次実行',
  },
  playwrightCoreCoexistence: playwrightOk,
  vitestVersionNotYetFixedForProduction: '5.1.2を互換性検証に使用したが、製品導入バージョン・配置・scripts反映はS9以降のユーザー承認事項',
}
fs.writeFileSync('apps/server/poc/c2/evidence/C2-PoC-10.json', JSON.stringify(summary, null, 2))
console.log(JSON.stringify({ verdict: summary.verdict, manifestHashesUnchanged, playwrightOk, hostTimings: summary.hostTimingsMs, containerChecks: containerEv.checks }, null, 2))
process.exit(pass ? 0 : 1)
