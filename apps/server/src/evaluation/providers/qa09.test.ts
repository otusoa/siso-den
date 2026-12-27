// OCR-QA-09 のラベル妥当性・情報漏洩防止・採点・試行間一致率の単体テスト（外部通信・課金なし）。
// 実行: cd apps/server && node --test src/evaluation/providers/qa09.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { QA09_PROMPT, QA09_SAMPLES, QA09_SORTED_SAMPLES } from './qa09-samples.ts'
import {
  QA09_LABELS_VERSION, QA09_MANIFEST_SHA256, buildQa09CallInput, computeQa09TrialMetrics, loadQa09Dataset,
  stripIVS, summarizeQa09ModelTrials,
} from './qa09.ts'
import { parseQaResponseWithZod, JSON_ARRAY_FORMAT_NOTE, type QaDecision } from './comparison.ts'
import { sha256Hex } from './guarded-http.ts'
import type { Qa09Dataset } from './qa09.ts'

const labelsMap = Object.fromEntries(QA09_SORTED_SAMPLES.map(s => [s.id, {
  imageText: s.imageText, ocr: s.ocr, expectedStatus: s.expectedStatus, caseType: s.caseType,
  pairTag: s.pairTag, variantGroup: s.variantGroup,
  ...(s.degradeText ? { degradeText: s.degradeText } : {}), labelRationale: s.labelRationale,
}]))

function makeFixtureDir(mutate?: (files: Record<string, string>) => void): { dir: string; manifestSha: string } {
  const dir = mkdtempSync(join(tmpdir(), 'qa09-test-'))
  const request = {
    dataset: 'ocr-qa-09', promptVersion: 'ocr-qa-image-v2', prompt: QA09_PROMPT,
    regions: QA09_SORTED_SAMPLES.map((s, i) => ({ id: s.id, page: s.page, box: [64, 74 + (i % 14) * 62, 300, 50] as [number, number, number, number], ocr: s.ocr })),
  }
  const labelsDoc = { labelVersion: QA09_LABELS_VERSION, provenance: 'synthetic-only', labels: labelsMap }
  const rawFiles: Record<string, string> = {
    'review-1.png': 'fake-png-1',
    'review-2.png': 'fake-png-2',
    'request.json': JSON.stringify(request),
    'labels.json': JSON.stringify(labelsDoc),
    'structure.json': JSON.stringify({ expectedStatuses: Object.fromEntries(QA09_SORTED_SAMPLES.map(s => [s.id, s.expectedStatus])) }),
  }
  mutate?.(rawFiles)
  const manifest: Record<string, string> = {}
  for (const [name, content] of Object.entries(rawFiles)) {
    const buf = Buffer.from(content, 'utf8')
    writeFileSync(join(dir, name), buf)
    manifest[name] = sha256Hex(buf)
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return { dir, manifestSha: sha256Hex(readFileSync(join(dir, 'manifest.json'))) }
}

function loadFixtureDataset(): Qa09Dataset {
  const { dir, manifestSha } = makeFixtureDir()
  try {
    return loadQa09Dataset(dir, { expectedManifestSha256: manifestSha })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function perfectDecisions(): QaDecision[] {
  return QA09_SORTED_SAMPLES.map(s => {
    const d: QaDecision = { id: s.id, status: s.expectedStatus, evidence: '画像とOCRを照合した' }
    if (s.expectedStatus === 'variant' || s.expectedStatus === 'substitution') d.reading = s.imageText
    return d
  })
}

test('QA-09-A: ラベルとケース設計の整合性（正しく認識した旧字体・異体字を誤りにしない等）', () => {
  assert.equal(QA09_SORTED_SAMPLES.length, 28)
  assert.equal(new Set(QA09_SORTED_SAMPLES.map(s => s.id)).size, 28)
  for (const page of [1, 2]) {
    const ids = QA09_SORTED_SAMPLES.filter(s => s.page === page).map(s => Number(s.id.split('-')[1]))
    assert.deepEqual(ids, Array.from({ length: 14 }, (_, i) => i + 1))
  }
  for (const s of QA09_SORTED_SAMPLES) {
    assert.ok(s.imageText !== s.ocr || s.expectedStatus === 'clear' || s.expectedStatus === 'unsure', `${s.id} の imageText/ocr と status の矛盾`)
    if (s.caseType === 1 || s.caseType === 2 || s.caseType === 3) {
      assert.equal(s.imageText, s.ocr, `${s.id}: 正常・正認識ケースは完全一致のはず`)
      assert.equal(s.expectedStatus, 'clear')
    }
    if (s.caseType === 4) {
      assert.notEqual(s.imageText, s.ocr)
      assert.equal(s.expectedStatus, 'variant')
    }
    if (s.caseType === 5 || s.caseType === 6) {
      assert.notEqual(s.imageText, s.ocr)
      assert.equal(s.expectedStatus, 'substitution')
    }
    if (s.caseType === 7) {
      assert.equal(s.expectedStatus, 'unsure')
      assert.ok(s.degradeText && s.imageText.includes(s.degradeText))
    }
    if (s.caseType === 8) {
      assert.ok(s.imageText.includes(String.fromCodePoint(0xe0100)))
      assert.equal(stripIVS(s.imageText), stripIVS(s.ocr))
    } else {
      assert.ok(!/[\u{e0100}-\u{e01ef}]/u.test(s.imageText))
    }
  }
  // 依頼の5組がすべてラベルに登場すること
  const allPairs = QA09_SAMPLES.map(s => s.pairTag).join(' ')
  for (const tag of ['邊・辺', '體・体', '國・国', '學・学', '舊・旧']) assert.ok(allPairs.includes(tag), tag)
  // 正解ラベル（100%正解の行動）自体が既存のZod契約を満たすこと
  const zod = parseQaResponseWithZod(JSON.stringify(perfectDecisions()), QA09_SORTED_SAMPLES.map(s => s.id))
  assert.equal(zod.ok, true, zod.ok ? '' : zod.issues.join(','))
})

test('QA-09-A: プロンプトはQA-03/08原文のまま、送信regionListに正解ラベルが漏洩しない', () => {
  const ds = loadFixtureDataset()
  const input = buildQa09CallInput(ds, 180000)
  assert.equal(input.prompt, QA09_PROMPT + JSON_ARRAY_FORMAT_NOTE)
  assert.equal(input.timeoutMs, 180000)
  const parsed = JSON.parse(input.ocrText) as { regionList: Record<string, unknown>[] }
  assert.ok(Array.isArray(parsed.regionList) && parsed.regionList.length === 28)
  assert.equal(Object.keys(parsed).length, 1)
  for (const row of parsed.regionList) {
    assert.deepEqual(Object.keys(row).sort(), ['box', 'id', 'ocr', 'page'])
  }
  // imageText と ocr が異なるケースでは、原典文字列（imageText）が ocrText 内に一切現れないこと
  for (const s of QA09_SORTED_SAMPLES.filter(x => x.imageText !== x.ocr)) {
    assert.ok(!input.ocrText.includes(s.imageText), `原典文字列 ${s.id} が送信ペイロードに混入`)
  }
  assert.ok(!input.ocrText.includes('expectedStatus') && !input.ocrText.includes('labelRationale'))
})

test('QA-09-A: データセット読込はManifest SHA-256ピン留め・全ファイルハッシュ・provenance・ラベル一致を検証する', () => {
  const good = makeFixtureDir()
  try {
    assert.throws(() => loadQa09Dataset(good.dir, { expectedManifestSha256: '0'.repeat(64) }), /qa09_manifest_sha_mismatch/)
    const ok = loadQa09Dataset(good.dir, { expectedManifestSha256: good.manifestSha })
    assert.equal(ok.provenanceVerified, true)
  } finally { rmSync(good.dir, { recursive: true, force: true }) }

  // ファイル改変でハッシュ不一致になること
  const tampered = makeFixtureDir()
  try {
    const reqPath = join(tampered.dir, 'request.json')
    writeFileSync(reqPath, readFileSync(reqPath, 'utf8').replace('山里', '川边'), 'utf8')
    assert.throws(() => loadQa09Dataset(tampered.dir, { expectedManifestSha256: tampered.manifestSha }), /qa09_dataset_file_hash_mismatch/)
  } finally { rmSync(tampered.dir, { recursive: true, force: true }) }

  // labels.json の provenance が合成でない場合は拒否
  const badProv = makeFixtureDir(files => {
    const j = JSON.parse(files['labels.json'])
    j.provenance = 'real-source'
    files['labels.json'] = JSON.stringify(j)
  })
  try {
    assert.throws(() => loadQa09Dataset(badProv.dir, { expectedManifestSha256: badProv.manifestSha }), /qa09_labels_provenance_invalid/)
  } finally { rmSync(badProv.dir, { recursive: true, force: true }) }

  // 実生成データセットがコード内ピン（QA09_MANIFEST_SHA256）で読めること
  const realDir = join(process.cwd(), '..', '..', '.data', 'ocr-qa-09')
  if (existsSync(join(realDir, 'manifest.json'))) {
    const real = loadQa09Dataset(realDir)
    assert.equal(real.inputManifestSha256, QA09_MANIFEST_SHA256)
    assert.equal(real.regionIds.length, 28)
    const input = buildQa09CallInput(real)
    for (const s of QA09_SORTED_SAMPLES.filter(x => x.imageText !== x.ocr)) {
      assert.ok(!input.ocrText.includes(s.imageText))
    }
  }
})

test('QA-09-C: 全正解回答の指標が満点になり、誤指摘・見逃し・OCR鶏返し・劣化時の推測を正しく検出する', () => {
  const ds = loadFixtureDataset()
  const perfect = computeQa09TrialMetrics(perfectDecisions(), ds.labels)
  assert.equal(perfect.normals.falseAlarmRate, 0)
  assert.equal(perfect.knownAnomaliesPrimary.exactStatus.rate, 1)
  assert.equal(perfect.variantIdentification.rate, 1)
  assert.equal(perfect.byCase.case7DegradedUnsure.rate, 1)
  assert.equal(perfect.readingCandidates.exactImageTextMatchGivenProvided.rate, 1)
  assert.equal(perfect.readingCandidates.parrotsOcrInsteadOfImageGivenProvided.rate, 0)

  const bad: QaDecision[] = perfectDecisions().map(d => ({ ...d }))
  const put = (id: string, patch: Partial<QaDecision>) => {
    const i = bad.findIndex(x => x.id === id)
    bad[i] = { ...bad[i], ...patch } as QaDecision
  }
  // 正しく認識された旧字体・異体字への誤指摘
  put('P1-3', { status: 'variant', reading: '川辺に早い柳が芽を出す' })
  put('P1-7', { status: 'variant', reading: '神理の教訓を説く' })
  // 字体誤変換の見逃し（clear 誤判定）
  put('P1-9', { status: 'clear' }); delete (bad.find(x => x.id === 'P1-9') as Partial<QaDecision>).reading
  // 種別違いの疑義（expected variant だが substitution と答える）→ anyDoubt には入り exactStatus には入らない
  put('P1-10', { status: 'substitution', reading: '身體の調子が良い' })
  // 劣化領域で保留せず推測して読み候補を返す（Zod契約自体は substitution+reading として通るが正解率を下げる）
  put('P2-9', { status: 'substitution', reading: '神庫の奥に古鏡がある' })
  // OCR文字列の鶏返し（画像は 舊 なのに reading が ocr の 旧友… になる）
  put('P1-11', { status: 'variant', reading: labelsMap['P1-11'].ocr })

  const zodCheck = parseQaResponseWithZod(JSON.stringify(bad), ds.regionIds)
  assert.equal(zodCheck.ok, true)
  const m = computeQa09TrialMetrics(bad, ds.labels)
  assert.equal(m.normals.falseAlarmDoubt, 2)
  assert.equal(m.normals.falseAlarmsOnOldOrVariantCorrect, 2)
  assert.equal(m.byCase.case2OldCorrectClear.rate, 0.75)
  assert.equal(m.byCase.case3VariantCorrectClear.rate, 0.5)
  assert.equal(m.knownAnomaliesPrimary.markedClear, 1)
  assert.equal(m.knownAnomaliesPrimary.exactStatus.numerator, perfect.knownAnomaliesPrimary.exactStatus.numerator - 2)
  assert.equal(m.byCase.case5SimilarSubstitution.numerator, 3) // ケース5自体は全正解のまま
  // P1-9(clear) と P1-10(substitution) の2件が variant 正解から外れるため variant 正解は 6/8
  assert.equal(m.byCase.case4FontConversionVariant.numerator, 6)
  // ケース4の8領域のうち clear 見逃しは P1-9 の1件だけなので anyDoubt は 7/8（P1-10 は種別違いの疑義として検出）
  assert.equal(m.byCase.case4AnyDoubtFlag.numerator, 7)
  assert.equal(m.byCase.case7DegradedUnsure.rate, 2 / 3)
  assert.equal(m.unsureAppropriateness.forcedJudgmentOnDegraded, 1)
  assert.equal(m.readingCandidates.readingGivenOnDegradedForced, 1)
  assert.ok(m.readingCandidates.parrotsOcrInsteadOfImageGivenProvided.numerator >= 1)
  assert.ok(m.variantIdentification.rate < 1)
})

test('QA-09-B: 試行間判定一致率とモデル集計が定義どおり計算され、採点試行が2回未満なら一致率を null にする', () => {
  const ds = loadFixtureDataset()
  const base = perfectDecisions()
  const flipped14 = base.map((d, idx) => idx < 14 ? { ...d, status: 'unsure' as const } : { ...d })
  const mkTrial = (trial: number, decisions: QaDecision[]) => ({
    ok: true, httpOk: true, jsonContractPassed: true, metrics: computeQa09TrialMetrics(decisions, ds.labels),
    decisions, costUsd: 0.01, durationMs: 1000, chargedCents: 1,
  })
  const t1 = mkTrial(1, base)

  const empty = summarizeQa09ModelTrials([], ds)
  assert.equal(empty.agreement.pairwiseStatusAgreement.rate, null)
  const one = summarizeQa09ModelTrials([t1], ds)
  assert.equal(one.agreement.pairwiseStatusAgreement.rate, null)
  assert.equal(one.agreement.meanModalStatusShare, null)
  assert.equal(one.agreement.unanimousRegionRate, null)

  const same = summarizeQa09ModelTrials([t1, mkTrial(2, base)], ds)
  assert.equal(same.agreement.pairwiseStatusAgreement.rate, 1)
  assert.equal(same.agreement.meanModalStatusShare, 1)
  assert.equal(same.agreement.unanimousRegionRate, 1)

  const three = summarizeQa09ModelTrials([t1, mkTrial(2, base), mkTrial(3, base)], ds)
  assert.equal(three.agreement.pairwiseStatusAgreement.rate, 1)

  const diff = summarizeQa09ModelTrials([t1, mkTrial(2, flipped14)], ds)
  assert.equal(diff.agreement.pairwiseStatusAgreement.numerator, 14)
  assert.equal(diff.agreement.pairwiseStatusAgreement.denominator, 28)
  assert.equal(diff.agreement.pairwiseStatusAgreement.rate, 0.5)
  assert.equal(diff.agreement.meanModalStatusShare, 0.75)
  assert.equal(diff.agreement.unanimousRegionRate, 0.5)
  assert.equal(diff.jsonContractPassRate, 1)
  assert.equal(diff.pooledKnownAnomalyExactPrimary.denominator, 26)
})

test('QA-09-B: JSON契約適合率は純粋なZod合否を示し、課金・billingポリシーや輸送失敗と分離される', () => {
  const ds = loadFixtureDataset()
  const tOk = { ok: true, httpOk: true, jsonContractPassed: true, metrics: computeQa09TrialMetrics(perfectDecisions(), ds.labels), decisions: perfectDecisions(), costUsd: 0.02, durationMs: 2000, chargedCents: 2 }
  const tHttpBad = { ok: false, httpOk: false, jsonContractPassed: false, metrics: null, costUsd: 0, durationMs: 1500, chargedCents: 0 }
  // HTTP 200だが billing_source 不許可で採点除外された応答。Zod自体は合格しているので JSON契約適合率の分子には入る
  const tPolicy = { ok: false, httpOk: true, jsonContractPassed: true, policyRejected: 'billing_source_not_allowed', metrics: null, costUsd: 0.01, durationMs: 1200, chargedCents: 1 }
  // HTTP 200だが Zod 不合格の応答（JSON契約不適合として数える）
  const tZodBad = { ok: false, httpOk: true, jsonContractPassed: false, metrics: null, costUsd: 0.01, durationMs: 1300, chargedCents: 1 }

  const s = summarizeQa09ModelTrials([tOk, tHttpBad, tPolicy, tZodBad], ds)
  assert.equal(s.http200CompletedCount, 3)
  assert.deepEqual(s.jsonContractPass, { numerator: 2, denominator: 3, rate: 2 / 3 })
  assert.equal(s.jsonContractPassRate, 2 / 3)
  assert.equal(s.policyRejectedCount, 1)
  assert.equal(s.scoredTrials, 1)
  assert.equal(s.scoredTrialShare.numerator, 1)
  assert.equal(s.scoredTrialShare.denominator, 4)
  assert.equal(s.pooledKnownAnomalyExactPrimary.rate, 1)
  assert.equal(s.pooledKnownAnomalyExactPrimary.denominator, 13)
  assert.equal(s.actualCostUsdTotal, 0.04)
  assert.equal(s.chargedCentsTotal, 4)
})

test('QA-09 CLIガード: 実送信条件から外れた指定はネットワーク送信・レポート生成より前に exit 2 で拒否される（オフライン）', () => {
  const script = fileURLToPath(new URL('../../../scripts/ocr-qa-09-run.ts', import.meta.url))
  const baseEnv: Record<string, string | undefined> = {
    ...process.env,
    SISO_EVALUATION_USE_OPENCODE: 'true',
    MOONSHOT_MODEL: 'kimi-k3.1-pro',
    DASHSCOPE_MODEL: 'qwen3.8-flash',
    MOONSHOT_TEMPERATURE: '', DASHSCOPE_TEMPERATURE: '',
    SISO_QA08_JSON_OBJECT_MODE: 'false',
    SISO_QA08_TOTAL_BUDGET_USD: '1.0', MOONSHOT_BUDGET_USD: '0.85', DASHSCOPE_BUDGET_USD: '0.15',
    SISO_QA08_MAX_REQUEST_USD: '0.25', SISO_QA08_MAX_REQUESTS: '10',
    SISO_QA08_TIMEOUT_MS: '180000',
    // 万が一カタログ段階へ進んでも外部APIへ課金されることがないようキー類を空にし、DBは到達不能ポートに置く
    OPENCODE_API_KEY: '', SISO_EVALUATION_OPENCODE_TOKEN_HELPER: 'false',
    MOONSHOT_API_KEY: '', DASHSCOPE_API_KEY: '', GEMINI_API_KEY: '',
    SISO_DATABASE_URL: '', SISO_POC_DATABASE_URL: '', SISO_QA09_DATABASE_URL: '',
  }
  const devDb = 'postgres://postgres:pw@127.0.0.1:55433/siso_dev'
  const cases: { name: string; env: Record<string, string>; args: string[]; match: RegExp }[] = [
    { name: 'モデルID変更', env: { MOONSHOT_MODEL: 'other-model' }, args: [], match: /モデルIDは/ },
    { name: 'OpenCode以外', env: { SISO_EVALUATION_USE_OPENCODE: 'false' }, args: [], match: /OpenCode従量課金経路/ },
    { name: 'temperature付与', env: { MOONSHOT_TEMPERATURE: '0.3' }, args: [], match: /temperature は省略/ },
    { name: 'jsonObjectMode有効', env: { SISO_QA08_JSON_OBJECT_MODE: 'true' }, args: [], match: /SISO_QA08_JSON_OBJECT_MODE/ },
    { name: '回数上限20', env: { SISO_QA08_MAX_REQUESTS: '20' }, args: [], match: /MAX_REQUESTS は 10/ },
    { name: '全体予算超過設定', env: { SISO_QA08_TOTAL_BUDGET_USD: '2.0' }, args: [], match: /全体予算は/ },
    { name: 'trials変更', env: {}, args: ['--trials', '3'], match: /--trials 5 固定/ },
    { name: 'DB未指定（空文字）', env: {}, args: ['--db-url', ''], match: /--db-url/ },
    { name: '開発DBと同一URL', env: { SISO_DATABASE_URL: devDb }, args: ['--db-url', devDb], match: /開発用・製品用データベースURLと一致/ },
    { name: '非許可DB名', env: {}, args: ['--db-url', 'postgres://postgres:pw@127.0.0.1:1/postgres'], match: /隔離検証DB名/ },
  ]
  for (const c of cases) {
    const tmpDir = mkdtempSync(join(tmpdir(), 'qa09-cli-'))
    const outFile = join(tmpDir, 'report.json')
    try {
      const dbArgs = c.args.includes('--db-url') ? [] : ['--db-url', 'postgres://postgres:pw@127.0.0.1:1/siso_qa08_live']
      const r = spawnSync(process.execPath, [script, '--allow-live', ...c.args, ...dbArgs, '--out', outFile], {
        env: { ...baseEnv, ...c.env },
        encoding: 'utf8',
        timeout: 20_000,
      })
      assert.equal(r.status, 2, `${c.name}: status=${r.status} stderr=${r.stderr}`)
      assert.match(r.stderr, c.match, c.name)
      assert.equal(existsSync(outFile), false, `${c.name}: 拒否されたのにレポートが作成された`)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  }
})

