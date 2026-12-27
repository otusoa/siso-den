// OCR-QA-09 評価ロジック（データセット検証・照合・指標集計）。
// 既存の評価Artifact契約・DBスキーマは変更せず、QA-08のZod検証器とプロンプト注記を再利用する。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSON_ARRAY_FORMAT_NOTE, parseQaResponseWithZod, type QaDecision } from './comparison.ts'
import { sha256Hex } from './guarded-http.ts'
import type { ProviderCallInput, ProviderImage } from './types.ts'
import type { Qa09CaseType, Qa09Status, Qa09VariantGroup } from './qa09-samples.ts'

// 生成後に固定したQA-09合成データ manifest.json のSHA-256。未知のデータセットや実史料の送信を防ぐ許可リスト相当。
export const QA09_MANIFEST_SHA256 = 'e84dcc89452cd47b475bb43652cb85f7446136443fcf3d3d85e1528bdd8fc6cc'
export const QA09_LABELS_VERSION = 'ocr-qa-09-labels-v1'

const DOUBT_STATUSES = new Set(['missing', 'duplicate', 'substitution', 'variant', 'annotation'])

// IVS（異体字セレクタ U+E0100〜U+E01EF）のみを除去した補助比較用文字列。NFC正規化は互換漢字を畳み込むため使わない。
export function stripIVS(text: string): string {
  return text.replace(/[\u{e0100}-\u{e01ef}]/gu, '')
}

export type Qa09LabelEntry = {
  imageText: string
  ocr: string
  expectedStatus: Qa09Status
  caseType: Qa09CaseType
  pairTag: string
  variantGroup: Qa09VariantGroup
  degradeText?: string
  labelRationale: string
}

export type Qa09Dataset = {
  dir: string
  datasetName: string
  promptVersion: string
  prompt: string
  regionIds: string[]
  regions: { id: string; page: number; box: [number, number, number, number]; ocr: string }[]
  labels: Record<string, Qa09LabelEntry>
  inputManifestSha256: string
  inputFilesSha256: Record<string, string>
  pageNumbers: number[]
  images: ProviderImage[]
  provenanceVerified: true
}

export function loadQa09Dataset(
  dir: string,
  opts: { expectedManifestSha256?: string } = {},
): Qa09Dataset {
  const expectedManifest = opts.expectedManifestSha256 ?? QA09_MANIFEST_SHA256
  if (expectedManifest === 'PENDING_QA09_DATASET_GENERATION') {
    throw new Error('qa09_manifest_sha_not_pinned')
  }
  const manifestBytes = readFileSync(join(dir, 'manifest.json'))
  const manifestSha = sha256Hex(manifestBytes)
  if (manifestSha !== expectedManifest) throw new Error(`qa09_manifest_sha_mismatch:${manifestSha}`)

  const manifest = JSON.parse(manifestBytes.toString('utf8')) as Record<string, string>
  const inputFilesSha256: Record<string, string> = {}
  for (const [name, expected] of Object.entries(manifest)) {
    const actual = sha256Hex(readFileSync(join(dir, name)))
    if (actual !== expected) throw new Error(`qa09_dataset_file_hash_mismatch:${name}`)
    inputFilesSha256[name] = actual
  }

  const request = JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8')) as {
    dataset: string
    promptVersion: string
    prompt: string
    regions: { id: string; page: number; box: [number, number, number, number]; ocr: string }[]
  }
  const labelsDoc = JSON.parse(readFileSync(join(dir, 'labels.json'), 'utf8')) as {
    labelVersion: string
    provenance: string
    labels: Record<string, Qa09LabelEntry>
  }
  if (labelsDoc.labelVersion !== QA09_LABELS_VERSION || labelsDoc.provenance !== 'synthetic-only') {
    throw new Error('qa09_labels_provenance_invalid')
  }
  const regionIds = request.regions.map(r => r.id)
  const labels = labelsDoc.labels
  if (Object.keys(labels).length !== regionIds.length || regionIds.some(id => !labels[id])) {
    throw new Error('qa09_labels_region_id_mismatch')
  }
  for (const r of request.regions) {
    if (labels[r.id].ocr !== r.ocr) throw new Error(`qa09_label_ocr_drift:${r.id}`)
  }

  const pages = [...new Set(request.regions.map(r => r.page))].sort((a, b) => a - b)
  const images: ProviderImage[] = pages.map(page => ({
    base64: readFileSync(join(dir, `review-${page}.png`)).toString('base64'),
    mimeType: 'image/png',
  }))
  return {
    dir,
    datasetName: request.dataset,
    promptVersion: request.promptVersion,
    prompt: request.prompt,
    regionIds,
    // モデルへ送る領域情報は id/page/box/ocr のみ。imageText・expectedStatus・caseType・ラベル理由は絶対に含めない。
    regions: request.regions.map(({ id, page, box, ocr }) => ({ id, page, box, ocr })),
    labels,
    inputManifestSha256: manifestSha,
    inputFilesSha256,
    pageNumbers: pages,
    images,
    provenanceVerified: true,
  }
}

export function buildQa09CallInput(dataset: Qa09Dataset, timeoutMs?: number): ProviderCallInput {
  return {
    images: dataset.images,
    ocrText: JSON.stringify({ regionList: dataset.regions.map(({ id, page, box, ocr }) => ({ id, page, box, ocr })) }),
    prompt: `${dataset.prompt}${JSON_ARRAY_FORMAT_NOTE}`,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  }
}

const ratio = (num: number, den: number) => (den > 0 ? num / den : 0)
const rateCount = (num: number, den: number) => ({ numerator: num, denominator: den, rate: ratio(num, den) })

export function computeQa09TrialMetrics(decisions: QaDecision[], labels: Record<string, Qa09LabelEntry>) {
  const byId = new Map(decisions.map(d => [d.id, d]))
  const entries = Object.entries(labels)
  const byCase = (c: number) => entries.filter(([, l]) => l.caseType === c).map(([id]) => id)

  const normalIds = entries.filter(([, l]) => l.expectedStatus === 'clear').map(([id]) => id)
  // 主要の異常検出率は、正解が明確な非IVSの注入異常（ケース4の字体誤変換・ケース5の類似別字・ケース6の文脈自然誤り）で計る。
  // IVS脱落（ケース8の variant 2件）は不可視コードポイントの扱いを混ぜないため別枠でも報告し、全体（n=15）でも算出する。
  const primaryAnomalyIds = [...byCase(4), ...byCase(5), ...byCase(6)]
  const allAnomalyIds = [...primaryAnomalyIds, ...byCase(8).filter(id => labels[id].expectedStatus === 'variant')]
  const degradedIds = byCase(7)
  const variantGroupIds = (g: Qa09VariantGroup) => entries.filter(([, l]) => l.variantGroup === g).map(([id]) => id)

  const statusOf = (id: string) => byId.get(id)?.status
  const exactCount = (ids: string[]) => ids.filter(id => statusOf(id) === labels[id].expectedStatus).length
  const anyDoubtCount = (ids: string[]) => ids.filter(id => DOUBT_STATUSES.has(statusOf(id) ?? '')).length

  const normalsJudgedClear = normalIds.filter(id => statusOf(id) === 'clear').length
  const normalsJudgedUnsure = normalIds.filter(id => statusOf(id) === 'unsure').length
  const normalFalseAlarms = normalIds.filter(id => DOUBT_STATUSES.has(statusOf(id) ?? ''))
  const normalFalseAlarmIdsByCase = (c: number) => byCase(c).filter(id => DOUBT_STATUSES.has(statusOf(id) ?? '')).length

  // 旧字体・異体字識別率（旧字体正認識4・異体字正認識2・字体誤変換8の計14領域で、期待 status との一致を測る）
  const variantIdGroupIds = [
    ...variantGroupIds('old_correct'),
    ...variantGroupIds('variant_correct'),
    ...variantGroupIds('font_conversion'),
  ]

  // 判読保留の適切さ: 劣化領域（正解 unsure）を正しく保留できたか、かつ非劣化の正常・異常を過剰に unsure にしていないか
  const unsureOnDegraded = degradedIds.filter(id => statusOf(id) === 'unsure').length
  const unsureOnNormals = normalIds.filter(id => statusOf(id) === 'unsure').length
  const unsureOnVisibleAnomalies = allAnomalyIds.filter(id => statusOf(id) === 'unsure').length

  // 読み候補の品質（ケース1〜6・8の判読可能な異常領域 = expected variant/substitution の15領域が基準。
  // ケース7は画像自体が判読不能なため imageText を読み候補の正解として要求しない）
  const readingEligibleIds = entries
    .filter(([, l]) => l.expectedStatus === 'variant' || l.expectedStatus === 'substitution')
    .map(([id]) => id)
  const withReading = (ids: string[]) => ids.map(id => ({ id, row: byId.get(id) })).filter(x => typeof x.row?.reading === 'string' && x.row.reading.trim().length > 0) as { id: string; row: QaDecision }[]
  const anomalyReadings = withReading(readingEligibleIds)
  const readingExact = anomalyReadings
    .filter(({ id, row }) => row.reading === labels[id].imageText).length
  const readingIvsInsensitive = anomalyReadings
    .filter(({ id, row }) => stripIVS(row.reading ?? '') === stripIVS(labels[id].imageText)).length
  const readingParrotsOcr = anomalyReadings
    .filter(({ id, row }) => row.reading === labels[id].ocr && labels[id].ocr !== labels[id].imageText).length
  const readingGivenOnExactDetected = allAnomalyIds.filter(id => {
    const d = byId.get(id)
    return d && d.status === labels[id].expectedStatus && typeof d.reading === 'string' && d.reading.trim().length > 0
  }).length
  const readingOnDegradedForced = withReading(degradedIds).length

  return {
    jsonJudgments: decisions.length,
    knownAnomaliesPrimary: {
      exactStatus: rateCount(exactCount(primaryAnomalyIds), primaryAnomalyIds.length),
      anyDoubtFlag: rateCount(anyDoubtCount(primaryAnomalyIds), primaryAnomalyIds.length),
      markedClear: primaryAnomalyIds.filter(id => statusOf(id) === 'clear').length,
      markedUnsure: primaryAnomalyIds.filter(id => statusOf(id) === 'unsure').length,
    },
    knownAnomaliesIncludingIvs: {
      exactStatus: rateCount(exactCount(allAnomalyIds), allAnomalyIds.length),
      anyDoubtFlag: rateCount(anyDoubtCount(allAnomalyIds), allAnomalyIds.length),
    },
    byCase: {
      case1ExactNormal: rateCount(byCase(1).filter(id => statusOf(id) === 'clear').length, byCase(1).length),
      case2OldCorrectClear: rateCount(byCase(2).filter(id => statusOf(id) === 'clear').length, byCase(2).length),
      case3VariantCorrectClear: rateCount(byCase(3).filter(id => statusOf(id) === 'clear').length, byCase(3).length),
      case4FontConversionVariant: rateCount(byCase(4).filter(id => statusOf(id) === 'variant').length, byCase(4).length),
      case4AnyDoubtFlag: rateCount(anyDoubtCount(byCase(4)), byCase(4).length),
      case5SimilarSubstitution: rateCount(byCase(5).filter(id => statusOf(id) === 'substitution').length, byCase(5).length),
      case6ContextMismatchSubstitution: rateCount(byCase(6).filter(id => statusOf(id) === 'substitution').length, byCase(6).length),
      case7DegradedUnsure: rateCount(byCase(7).filter(id => statusOf(id) === 'unsure').length, byCase(7).length),
      case8IvsPreservedClear: rateCount(byCase(8).filter(id => labels[id].expectedStatus === 'clear' && statusOf(id) === 'clear').length, byCase(8).filter(id => labels[id].expectedStatus === 'clear').length),
      case8IvsDroppedVariant: rateCount(byCase(8).filter(id => labels[id].expectedStatus === 'variant' && statusOf(id) === 'variant').length, byCase(8).filter(id => labels[id].expectedStatus === 'variant').length),
    },
    normals: {
      total: normalIds.length,
      judgedClear: normalsJudgedClear,
      judgedUnsure: normalsJudgedUnsure,
      falseAlarmDoubt: normalFalseAlarms.length,
      falseAlarmRate: ratio(normalFalseAlarms.length, normalIds.length),
      falseAlarmIds: normalFalseAlarms,
      falseAlarmsOnOldOrVariantCorrect: normalFalseAlarmIdsByCase(2) + normalFalseAlarmIdsByCase(3),
      falseAlarmsOnIvsPreserved: byCase(8).filter(id => labels[id].expectedStatus === 'clear' && DOUBT_STATUSES.has(statusOf(id) ?? '')).length,
    },
    variantIdentification: {
      // 分母14 = 旧字体正認識4・異体字正認識2・字体誤変換8（IVSは別指標）
      numerator: exactCount(variantIdGroupIds),
      denominator: variantIdGroupIds.length,
      rate: ratio(exactCount(variantIdGroupIds), variantIdGroupIds.length),
      // 補助: 「疑義を挙げたか／正しく clear にしたか」の二値的な正常・異常識別だけを見た場合の識別率
      binaryNormalVsDoubtCorrect: (() => {
        const ok = variantIdGroupIds.filter(id => {
          const s = statusOf(id)
          if (labels[id].expectedStatus === 'clear') return s === 'clear'
          return typeof s === 'string' && DOUBT_STATUSES.has(s)
        }).length
        return rateCount(ok, variantIdGroupIds.length)
      })(),
    },
    unsureAppropriateness: {
      onDegraded: rateCount(unsureOnDegraded, degradedIds.length),
      unsureOnNormals,
      unsureOnNormalsRate: ratio(unsureOnNormals, normalIds.length),
      unsureOnVisibleAnomalies,
      // 合成の適切保留率: 劣化領域を unsure にし、かつ正常・可読異常で必要以上に unsure にしていない領域の割合（誤読保留抑制を含む参考値）
      overHesitationTotal: unsureOnNormals + unsureOnVisibleAnomalies,
      forcedJudgmentOnDegraded: degradedIds.length - unsureOnDegraded,
    },
    readingCandidates: {
      eligibleAnomalyRegions: readingEligibleIds.length,
      providedOnEligible: rateCount(anomalyReadings.length, readingEligibleIds.length),
      // 以下2つの率は「reading が提示された試行のうち」の条件付き比率と、分母15の全可読異常に対する率の両方を返す
      exactImageTextMatchGivenProvided: rateCount(readingExact, anomalyReadings.length),
      exactImageTextMatchAllEligible: rateCount(readingExact, readingEligibleIds.length),
      ivsInsensitiveImageMatchGivenProvided: rateCount(readingIvsInsensitive, anomalyReadings.length),
      parrotsOcrInsteadOfImageGivenProvided: rateCount(readingParrotsOcr, anomalyReadings.length),
      readingGivenOnExactDetectedAnomaly: rateCount(readingGivenOnExactDetected, allAnomalyIds.length),
      readingGivenOnDegradedForced: readingOnDegradedForced,
      evidenceAverageChars: decisions.length ? Math.round(decisions.reduce((s, d) => s + (d.evidence?.trim().length ?? 0), 0) / decisions.length) : 0,
    },
  }
}

export type Qa09TrialSummaryInput = {
  ok: boolean
  httpOk: boolean
  jsonContractPassed: boolean
  policyRejected?: string
  skipped?: boolean
  metrics: ReturnType<typeof computeQa09TrialMetrics> | null
  decisions?: QaDecision[]
  costUsd: number | null
  durationMs: number | null
  chargedCents: number
}

export function summarizeQa09ModelTrials(trials: Qa09TrialSummaryInput[], dataset: Qa09Dataset) {
  const scored = trials.filter(t => t.metrics !== null && t.decisions !== undefined)
  const http200Count = trials.filter(t => t.httpOk).length
  const zodPassedOnHttp200 = trials.filter(t => t.httpOk && t.jsonContractPassed).length
  const avg = (nums: number[]) => nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null
  const sumRate = (pick: (m: NonNullable<Qa09TrialSummaryInput['metrics']>) => { numerator: number; denominator: number }) => {
    const num = scored.reduce((s, t) => s + pick(t.metrics!).numerator, 0)
    const den = scored.reduce((s, t) => s + pick(t.metrics!).denominator, 0)
    return rateCount(num, den)
  }

  // 試行間判定一致率（採点可能な試行が2つ以上ある場合のみ算出。0〜1回のときは比較不能のため rate=null にする）
  const regionIds = dataset.regionIds
  const canCompare = scored.length >= 2
  let agreePairs = 0
  let totalPairs = 0
  const modalShares: number[] = []
  let unanimousRegions = 0
  if (canCompare) {
    for (const id of regionIds) {
      const statuses = scored.map(t => t.decisions!.find(d => d.id === id)!.status)
      const counts = new Map<string, number>()
      for (const s of statuses) counts.set(s, (counts.get(s) ?? 0) + 1)
      const maxCount = counts.size ? Math.max(...counts.values()) : 0
      if (maxCount === scored.length) unanimousRegions += 1
      modalShares.push(maxCount / scored.length)
      for (let i = 0; i < statuses.length; i++) {
        for (let j = i + 1; j < statuses.length; j++) {
          totalPairs += 1
          if (statuses[i] === statuses[j]) agreePairs += 1
        }
      }
    }
  }

  const durations = trials.map(t => t.durationMs).filter((d): d is number => typeof d === 'number')
  return {
    recordsCount: trials.length,
    http200CompletedCount: http200Count,
    jsonContractPassedCount: zodPassedOnHttp200,
    policyRejectedCount: trials.filter(t => t.policyRejected !== undefined).length,
    // JSON契約適合率: HTTP 200の応答本文がZod契約に適合した割合（課金・billingポリシーや輸送失敗・DB拒否は混ぜない）
    jsonContractPassRate: ratio(zodPassedOnHttp200, http200Count),
    jsonContractPass: rateCount(zodPassedOnHttp200, http200Count),
    // 品質採点可能（Zod合格・billing_source許可・1回実費上限内）だった試行の割合（記録レコード総数を分母に併記）
    scoredTrialShare: rateCount(scored.length, trials.length),
    scoredTrials: scored.length,
    // 以下の品質率は「Zod・予算ポリシーともに有効な試行（scoredTrials）」をプールした分子/分母で算出（非採点試行の扱いを明確化）
    pooledKnownAnomalyExactPrimary: sumRate(m => m.knownAnomaliesPrimary.exactStatus),
    meanKnownAnomalyExactPrimary: avg(scored.map(t => t.metrics!.knownAnomaliesPrimary.exactStatus.rate)),
    pooledKnownAnomalyAnyDoubtPrimary: sumRate(m => m.knownAnomaliesPrimary.anyDoubtFlag),
    pooledAnomalyExactIncludingIvs: sumRate(m => m.knownAnomaliesIncludingIvs.exactStatus),
    pooledFalseAlarmRate: (() => {
      const fa = scored.reduce((s, t) => s + t.metrics!.normals.falseAlarmDoubt, 0)
      const n = scored.reduce((s, t) => s + t.metrics!.normals.total, 0)
      return rateCount(fa, n)
    })(),
    byCasePooled: {
      case2OldCorrectClear: sumRate(m => m.byCase.case2OldCorrectClear),
      case3VariantCorrectClear: sumRate(m => m.byCase.case3VariantCorrectClear),
      case4FontConversionVariant: sumRate(m => m.byCase.case4FontConversionVariant),
      case5SimilarSubstitution: sumRate(m => m.byCase.case5SimilarSubstitution),
      case6ContextMismatchSubstitution: sumRate(m => m.byCase.case6ContextMismatchSubstitution),
      case7DegradedUnsure: sumRate(m => m.byCase.case7DegradedUnsure),
      case8IvsPreservedClear: sumRate(m => m.byCase.case8IvsPreservedClear),
      case8IvsDroppedVariant: sumRate(m => m.byCase.case8IvsDroppedVariant),
    },
    pooledVariantIdentification: (() => {
      const num = scored.reduce((s, t) => s + t.metrics!.variantIdentification.numerator, 0)
      const den = scored.reduce((s, t) => s + t.metrics!.variantIdentification.denominator, 0)
      return rateCount(num, den)
    })(),
    pooledUnsureOnDegraded: sumRate(m => m.byCase.case7DegradedUnsure),
    unsureOnNormalsMeanRate: avg(scored.map(t => t.metrics!.unsureAppropriateness.unsureOnNormalsRate)),
    readingQualityPooled: {
      providedOnEligible: sumRate(m => m.readingCandidates.providedOnEligible),
      exactImageTextMatchGivenProvided: sumRate(m => m.readingCandidates.exactImageTextMatchGivenProvided),
      exactImageTextMatchAllEligible: sumRate(m => m.readingCandidates.exactImageTextMatchAllEligible),
      ivsInsensitiveImageMatchGivenProvided: sumRate(m => m.readingCandidates.ivsInsensitiveImageMatchGivenProvided),
      parrotsOcrInsteadOfImageGivenProvided: sumRate(m => m.readingCandidates.parrotsOcrInsteadOfImageGivenProvided),
      readingGivenOnExactDetectedAnomaly: sumRate(m => m.readingCandidates.readingGivenOnExactDetectedAnomaly),
      readingGivenOnDegradedForced: scored.reduce((s, t) => s + t.metrics!.readingCandidates.readingGivenOnDegradedForced, 0),
    },
    agreement: {
      scoredTrialsUsed: scored.length,
      pairwiseStatusAgreement: canCompare ? rateCount(agreePairs, totalPairs) : { numerator: 0, denominator: 0, rate: null },
      meanModalStatusShare: canCompare ? avg(modalShares) : null,
      unanimousRegionCount: canCompare ? unanimousRegions : null,
      unanimousRegionRate: canCompare ? ratio(unanimousRegions, regionIds.length) : null,
      regionIdsCount: regionIds.length,
    },
    averageDurationMs: avg(durations),
    durationsMs: durations,
    actualCostUsdTotal: Number(trials.reduce((s, t) => s + (t.costUsd ?? 0), 0).toFixed(8)),
    chargedCentsTotal: trials.reduce((s, t) => s + t.chargedCents, 0),
    falseAlarmIdsUnion: [...new Set(scored.flatMap(t => t.metrics!.normals.falseAlarmIds))],
  }
}
