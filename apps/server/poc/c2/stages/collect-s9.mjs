import fs from 'node:fs'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

// 最終Stage集約とS9提出用の索引証跡を生成する（製品ファイルは読み取りのみ）
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'))
const stages = {}
for (const s of ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8']) {
  const j = read(`apps/server/poc/c2/evidence/${s}.json`)
  stages[s] = {
    verdict: j.verdict,
    timestamp: j.timestamp || j.implementedAt || j.recordedAt,
    gitHead: j.gitHead,
    totalTests: j.actual?.total ?? j.suite?.total ?? null,
    passedTests: j.actual?.passed ?? j.suite?.passed ?? null,
    failedTests: j.actual?.failed ?? j.suite?.failed ?? 0,
    vitestWallTimeMs: j.wallTimeMs ?? null,
    stubDelta: j.actual?.stubCounts ? j.actual.stubCounts.deltaPrimary8080 : (j.metrics ? 'case-level verified inside tests' : null),
    metrics: (j.metrics || []).map((m) => ({ key: m.key, value: m.value })),
  }
}
const allStagesPass = Object.values(stages).every((s) => s.verdict === 'pass')
const c10 = read('apps/server/poc/c2/evidence/C2-PoC-10.json')
const hash = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const expectedHashes = {
  'package.json': '307eb9b87d82a81d704b5b7d6d02a4dd59e474389c85e480cb3c8305e16183eb',
  'pnpm-lock.yaml': 'e08a29c4ff91cf54766d8ed9fa023a0d3856fa74d189dd84d37b0f557ba05b5f',
  'apps/server/package.json': '17dbf7360126b51ed9da36b0c4cb7bc767e8aab1d784b6e3951ab6f4aa092251',
  'apps/web/package.json': '03ae346beabd890a51226b2dde676748e7b84ca27804241431ddec0ff6dd89a1',
  'packages/shared/package.json': '23855f53b28c8704646df02c920d0f2565d669ad7f11ba951315d3203dfe960a',
}
const manifestHashesUnchanged = Object.entries(expectedHashes).every(([p, h]) => hash(p) === h)
const gitStatusPorcelain = execFileSync('git', ['status', '--porcelain=v1'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
const outsidePocChanges = gitStatusPorcelain.filter((line) => !line.includes('apps/server/poc/c2/'))
const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

const s9 = {
  stage: 'S9',
  recordedAt: new Date().toISOString(),
  verdict: allStagesPass && c10.verdict === 'pass' && manifestHashesUnchanged && outsidePocChanges.length === 0 ? 'proposal-ready' : 'incomplete',
  git: {
    branch: 'feat/ocr-ui', currentHead: head,
    initialTaskBaselineHead: 'def9a4796d13c6433c5cc3964fce810b65c3895b',
    noteOnCommit7f2e141: 'ユーザーの依頼でコミットメッセージ案を作成し、ユーザー自身が 7f2e141 としてコミット・push 済み（remote refs/heads/feat/ocr-ui も同SHA）。以降の追加差分のコミットは当方では行っていない。',
    porcelainChangesAllInsidePocDir: outsidePocChanges.length === 0,
    porcelainCount: gitStatusPorcelain.length,
  },
  productManifestAndLockHashesUnchanged: manifestHashesUnchanged,
  stages,
  vitestC2PoC10: { verdict: c10.verdict, compatibility: c10.compatibility, containerTimingsMs: c10.containerResults.timingsMs, hostTimingsMs: c10.hostTimingsMs, containerChecks: c10.containerResults.checks },
  independentTypecheck: { command: 'pnpm --filter @siso-den/server typecheck', status: 'pass', exitCode: 0, wallMs: 28229 },
  notRunItems: [
    { item: '外部AI Providerへの送信・実APIキー使用・実史料の外部送信', reason: '仕様・実行指示で全面禁止。PoCを通じて外部Provider通信0件' },
    { item: '外部AI送信まで明示許諾された実史料fixture', reason: '許諾根拠がリポジトリで確認できず推定禁止のため。合成namespace分離のみ検証' },
    { item: 'QA-07 product.test.ts（PlaywrightブラウザE2E・Nitro統合）', reason: '既存QA DB（siso_qa07_product等）への書き込みが指示で禁止のため。C1 mock-onlyは専用DBのTask単位検証で確認' },
    { item: '実Nitro/EdgeサーバーのHTTP APIルート経由でのPreview/Confirm E2E', reason: 'PoCはサービス関数層＋実Graphile Worker＋実Guarded Fetch＋ローカルstubで接続。APIパスは設計案' },
    { item: '本番相当の外部公開HTTPS接続先に対するTLSピン留め実通信', reason: '実Provider・外部通信禁止のため。lookupピン固定は内部stub HTTPの実socketで、TLSオプション(servername/rejectUnauthorized)はコード上の構成確認' },
    { item: '製品migration・permissions.sql適用・製品CIワークフローへのAST検査組込み', reason: '禁止事項・PoC範囲外のため設計案としてのみ提示' },
  ],
  environmentDisposition: {
    decision: '保持（隔離状態のまま。合成データのみで許諾実史料の本文・画像は入っていない）',
    detail: 'compose project siso-c2-poc のdb/stub/worker、network siso-c2-poc_internal（internal: true）、volume siso-c2-poc_pgdata を残す。外部egressはコンテナidle中も遮断され、DB/stubのホスト公開ポートはない。破棄は利用者判断で `docker compose -f apps/server/poc/c2/compose.yaml down -v`（必要なら .data/c2-poc-vitest-* も削除）',
  },
  nextUserDecisions: [
    'PoC物理案の採否と最小テーブル数（不変JSONB列中心か、参照用の主要列を別カラムにするか）',
    'consume_preview / transition_budget_reservation の SECURITY DEFINER 関数化の範囲とDBロール分離（siso_app共有のままかWorker専用ロールを分けるか）',
    '権利Evidenceの保持期間・Review期限の既定値・Provider Profileの再確認期限とApproval（構成承認）との責務分担（C3との境界）',
    '価格マスター版の保存形態（専用表かProfile Revisionに内包するか）',
    'AUTH-EのBetter Auth Access Control pluginを正式導入するか（現行はusername＋role/stopped＋独自ガード。C2では現行再利用を検証済み）',
    'runs.kind/artifacts.kind/共有artifactKindSchema に ocr_evaluate / ocr_evaluation / ocr_evaluation_review を正式追加することの承認（既存未決定事項）',
    '並行Workerのジョブlease/fencing・回収猶予秒数の仕様（S6の5並行で安全側unknown化による成果非確定が発生した点の対策）',
    'Guarded Fetchの本番HTTPS通信でのlookup pinning実検証手順とCI/本番egressネットワーク遮断の要否（Docker internal networkを使わない環境での防御）',
    'Vitestの製品導入バージョン（検証は5.1.2）・ワークスペース上の配置パッケージ・pnpm test等のscripts変更（C2-PoC-10案の承認）',
    'PoC用Dockerコンテナ・DB・volume・.data内のVitest一時環境の破棄タイミング',
  ],
}
fs.writeFileSync('apps/server/poc/c2/evidence/S9.json', JSON.stringify(s9, null, 2))
console.log(JSON.stringify({ verdict: s9.verdict, allStagesPass, c10: c10.verdict, manifestHashesUnchanged, outsidePocChanges }, null, 2))
