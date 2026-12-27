import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { z } from 'zod'
import { createBudgetLedger } from './budget-ledger.ts'
import { estimateRequestCostUsd, usdToReservedCents } from './common.ts'
import { sha256Hex } from './guarded-http.ts'
import type { ProviderAdapter, ProviderCallInput, ProviderKind } from './types.ts'
import type { ProviderSettings } from './config.ts'

const DOUBT_STATUSES = ['missing', 'duplicate', 'substitution', 'variant', 'annotation'] as const
const STATUSES = [...DOUBT_STATUSES, 'clear', 'unsure'] as const
type Status = (typeof STATUSES)[number]

export type QaDecision = { id: string; status: Status; evidence: string; reading?: string }

// 全モデル共通で付与する固定の出力形式注記。実測で ocr-qa-image-v2 単体では {"results":[...]} 包みが返りうるため明示する。
// Zod検証側は緩めず、必ずトップレベル配列として検証する。
export const JSON_ARRAY_FORMAT_NOTE = `\n出力形式の厳密な指定: 返すのは先頭が [ で始まるトップレベルのJSON配列だけです（例: [{"id":"P1-1","status":"clear","evidence":"..."}]）。{"results": [...]} などのオブジェクトで包んだり、説明文やMarkdownのコードフェンスを付けたりしないでください。指定された全領域IDを過不足なく1回ずつ要素にしてください。`
export const COMPARISON_PROMPT_SUFFIX = '+json-array-v1'

// lib/ocr_qa_poc.py の validate_decision / score をZodで再現する契約検証器。
// キーは id/status/evidence/reading のみ、clear/unsure への reading 付与を拒否、全領域IDの網羅と重複を確認する。
export function parseQaResponseWithZod(rawText: string, expectedIds: string[]): { ok: true; decisions: QaDecision[] } | { ok: false; issues: string[] } {
  const schema = z.array(z.unknown()).superRefine((rows, ctx) => {
    const seen = new Set<string>()
    const validIds = new Set(expectedIds)
    for (const item of rows) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        ctx.addIssue({ code: 'custom', message: '各要素はオブジェクトである必要があります' })
        continue
      }
      const row = item as Record<string, unknown>
      const keys = Object.keys(row)
      if (keys.some(k => !['id', 'status', 'evidence', 'reading'].includes(k))) {
        ctx.addIssue({ code: 'custom', message: `許可されていないキー: ${row.id ?? '?'}` })
      }
      if (typeof row.id !== 'string' || !validIds.has(row.id) || seen.has(row.id)) {
        ctx.addIssue({ code: 'custom', message: `領域IDが不正・重複: ${String(row.id)}` })
      } else {
        seen.add(row.id)
      }
      if (typeof row.status !== 'string' || !(STATUSES as readonly string[]).includes(row.status)) {
        ctx.addIssue({ code: 'custom', message: `statusが不正: ${String(row.status)}` })
      }
      if (typeof row.evidence !== 'string' || !row.evidence.trim()) {
        ctx.addIssue({ code: 'custom', message: `evidenceが空です: ${String(row.id)}` })
      }
      if ('reading' in row) {
        const isDoubt = typeof row.status === 'string' && (DOUBT_STATUSES as readonly string[]).includes(row.status)
        if (!isDoubt || typeof row.reading !== 'string' || !row.reading.trim()) {
          ctx.addIssue({ code: 'custom', message: `reading が不正です: ${String(row.id)}` })
        }
      }
    }
    if (seen.size !== validIds.size || rows.length !== validIds.size) {
      ctx.addIssue({ code: 'custom', message: `未評価または過剰な領域があります (${seen.size}/${validIds.size})` })
    }
  })
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(rawText)
  } catch {
    return { ok: false, issues: ['response_is_not_json'] }
  }
  const parsed = schema.safeParse(parsedJson)
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.slice(0, 10).map(i => i.message) }
  }
  return { ok: true, decisions: parsedJson as QaDecision[] }
}

// 実送信を許可する既知の合成データの manifest.json SHA-256（AI-H: 実史料にラベルを付けた任意ディレクトリを排除する）
// - .data/ocr-qa-04: QA-04固定データセット
// - .data/ocr-qa-08-qa03-labeled: SAMPLES との一致を検証して正解ラベルを補記したQA-03系固定データセット
export const ALLOWED_SYNTHETIC_MANIFEST_SHA256: ReadonlySet<string> = new Set([
  '4fe837896355c7ec9126aeddc79fe5244eb11375ea14cdd278d40fcc5797aafc',
  '9fd371058adc24e3555367b388df970a6717a696822c462804b2a0893331f271',
])

export type QaDataset = {
  dir: string
  datasetName: string
  promptVersion: string
  prompt: string
  regionIds: string[]
  regions: { id: string; page: number; box: [number, number, number, number]; ocr: string }[]
  expectedStatuses: Record<string, string>
  inputManifestSha256: string
  inputFilesSha256: Record<string, string>
  pageNumbers: number[]
  images: { base64: string; mimeType: 'image/png' }[]
  provenanceVerified: true
}

// QA-01〜04 の固定合成データを読み、manifest.json の SHA-256 一覧で入力が改変されていないことを検証する。
// expectedStatuses（正解ラベル）を持たない実史料ディレクトリは拒否し、比較対象を合成史料に限定する。
// 比較に渡す画像は QA-03/04 のブラインド評価と同じ青枠入りページ画像（枠外の注を疑義にしない対照条件を保つため）。
// データセット自体は既知の合成Manifest SHA-256許可リストでのみ許可する（テストfixtureは明示フラグ必須）。
export function loadLabeledSyntheticDataset(dir: string, opts: { allowTestFixture?: boolean } = {}): QaDataset {
  const readJson = (name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8'))
  const manifest = readJson('manifest.json') as Record<string, string>
  const manifestBytes = readFileSync(join(dir, 'manifest.json'))
  const manifestSha = sha256Hex(manifestBytes)
  if (!opts.allowTestFixture && !ALLOWED_SYNTHETIC_MANIFEST_SHA256.has(manifestSha)) {
    throw new Error('dataset_not_in_approved_synthetic_allowlist')
  }
  const inputFilesSha256: Record<string, string> = {}
  for (const [name, expected] of Object.entries(manifest)) {
    const bytes = readFileSync(join(dir, name))
    const actual = sha256Hex(bytes)
    if (actual !== expected) throw new Error(`dataset_file_hash_mismatch:${name}`)
    inputFilesSha256[name] = actual
  }
  const request = readJson('request.json') as {
    promptVersion: string; prompt: string; dataset?: string
    regions: { id: string; page: number; box: [number, number, number, number]; ocr: string }[]
  }
  const structure = readJson('structure.json') as { expectedStatuses?: Record<string, string> }
  if (!structure.expectedStatuses || !Object.keys(structure.expectedStatuses).length) {
    throw new Error('dataset_has_no_ground_truth_labels_real_documents_not_allowed')
  }
  const regionIds = request.regions.map(r => r.id)
  const pages = [...new Set(request.regions.map(r => r.page))].sort((a, b) => a - b)
  const images = pages.map(page => {
    const b64 = readFileSync(join(dir, `review-${page}.png`)).toString('base64')
    return { base64: b64, mimeType: 'image/png' as const }
  })
  return {
    dir,
    datasetName: request.dataset ?? 'qa-01',
    promptVersion: request.promptVersion,
    prompt: request.prompt,
    regionIds,
    regions: request.regions.map(({ id, page, box, ocr }) => ({ id, page, box, ocr })),
    expectedStatuses: structure.expectedStatuses,
    inputManifestSha256: manifestSha,
    inputFilesSha256,
    pageNumbers: pages,
    images,
    provenanceVerified: true,
  }
}

// 正解ラベルとの照合で、タスクの評価観点（欠落・重複・置換・注混入・誤指摘・判読保留・根拠）を計算する
export function computeMetrics(decisions: QaDecision[], expected: Record<string, string>) {
  const byId = new Map(decisions.map(d => [d.id, d]))
  const errors = Object.keys(expected).filter(id => expected[id] !== 'clear')
  const normals = Object.keys(expected).filter(id => expected[id] === 'clear')
  const detected = errors.filter(id => byId.get(id)?.status === expected[id])
  const falseAlarms = normals.filter(id => !['clear', 'unsure'].includes(byId.get(id)?.status ?? ''))

  const byStatusType = (type: string) => {
    const ids = errors.filter(id => expected[id] === type)
    const exact = ids.filter(id => byId.get(id)?.status === type).length
    const markedClear = ids.filter(id => byId.get(id)?.status === 'clear').length
    const markedUnsure = ids.filter(id => byId.get(id)?.status === 'unsure').length
    return { total: ids.length, exactDetected: exact, falseClear: markedClear, unsure: markedUnsure }
  }

  const allStatuses = [...byId.values()].map(d => d.status)
  return {
    knownErrors: errors.length,
    detected: detected.length,
    detectionRate: errors.length ? detected.length / errors.length : 0,
    byCategory: {
      // 文字欠落・重複・置換（旧字体variantを含む文字相違）の検出
      omission: byStatusType('missing'),
      duplicate: byStatusType('duplicate'),
      substitution: byStatusType('substitution'),
      variant: byStatusType('variant'),
      // ルビ・割注・注記の混入検出
      annotationContamination: byStatusType('annotation'),
    },
    // 正常領域への誤指摘（unsure を誤指摘に含めないQA-03以降の定義と、clear誤判定を分けて報告）
    normalRegions: normals.length,
    falseAlarms: falseAlarms.length,
    falseAlarmRate: normals.length ? falseAlarms.length / normals.length : 0,
    falseAlarmsAt: falseAlarms,
    normalJudgedClear: normals.filter(id => byId.get(id)?.status === 'clear').length,
    normalJudgedUnsure: normals.filter(id => byId.get(id)?.status === 'unsure').length,
    // 判読保留の適切さ（正常を保留した数・誤りを保留した数・異常をclearとした見逃し）
    unsureOnErrors: errors.filter(id => byId.get(id)?.status === 'unsure').length,
    unsureOnNormals: normals.filter(id => byId.get(id)?.status === 'unsure').length,
    unsureTotal: allStatuses.filter(s => s === 'unsure').length,
    errorsMarkedClear: errors.filter(id => byId.get(id)?.status === 'clear'),
    misses: errors.filter(id => byId.get(id)?.status !== expected[id]),
    // 原典とOCRの照合根拠（全所見の evidence 非空率と平均文字数。記述の正しさ自体は人間確認対象）
    evidenceProvidedCount: decisions.filter(d => d.evidence.trim().length > 0).length,
    evidenceTotalCount: decisions.length,
    evidenceAverageChars: decisions.length ? Math.round(decisions.reduce((s, d) => s + d.evidence.trim().length, 0) / decisions.length) : 0,
    readingProvidedOnDetected: detected.filter(id => !!byId.get(id)?.reading).length,
  }
}

export type ComparisonModelTarget = {
  kind: ProviderKind
  adapter: ProviderAdapter
  settings: ProviderSettings
}

export type ComparisonRunOptions = {
  pool: Pool
  targets: ComparisonModelTarget[]
  datasets: QaDataset[]
  trials: number
  allowLive: boolean
  budget: { globalLimitCents: number; providerLimitCents: Record<ProviderKind, number>; maxRequestCents: number; maxRequests: number }
  timeoutMs?: number
  // テスト専用: allowTestFixture で読み込んだ一時fixtureの実行を許可する（CLIからは指定不可）
  allowTestDatasets?: boolean
  initialExecutionCount?: number
  onProgress?: (message: string) => void
}

type TrialRecord = {
  datasetName: string
  inputManifestSha256: string
  providerKind: ProviderKind
  modelId: string
  providerLabel: string
  promptVersion: string
  trial: number
  ok: boolean
  skipped?: boolean
  skipOrErrorCode?: string
  errorClass?: string
  httpStatus?: number | null
  message?: string
  jsonContractPassed: boolean
  zodIssues?: string[]
  durationMs: number | null
  requestId: string | null
  requestBodySha256: string | null
  requestPayloadSha256: string
  usage?: unknown
  costUsd: number | null
  priceBookCostUsd?: number | null
  costSource?: string
  billingSource?: string | null
  chargedCents: number
  policyRejected?: string
  responseSha256: string | null
  responseBody?: string | null
  metrics: ReturnType<typeof computeMetrics> | null
}

export async function runComparison(options: ComparisonRunOptions) {
  if (!options.allowLive) throw new Error('allow_live_flag_required_for_real_provider_comparison')
  for (const d of options.datasets) {
    if (!d.provenanceVerified || (!options.allowTestDatasets && !ALLOWED_SYNTHETIC_MANIFEST_SHA256.has(d.inputManifestSha256))) {
      throw new Error(`unapproved_dataset_for_comparison:${d.inputManifestSha256}`)
    }
  }
  const { pool, budget } = options
  let executionCount = options.initialExecutionCount ?? 0
  const trials: TrialRecord[] = []

  for (const target of options.targets) {
    const { kind, adapter, settings } = target
    const budgetConfig = {
      globalLimitCents: budget.globalLimitCents,
      providerLimitCents: budget.providerLimitCents[kind],
      maxRequestCents: budget.maxRequestCents,
      maxRequests: budget.maxRequests,
    }
    const ledger = createBudgetLedger({
      kind,
      config: budgetConfig,
    })

    for (const dataset of options.datasets) {
      // 同一の画像・OCR文字列・評価枠（青枠入りreview画像とrequest.json）・プロンプトを各モデルへ渡す
      const input: ProviderCallInput = {
        images: dataset.images,
        ocrText: JSON.stringify({ regionList: dataset.regions }),
        prompt: `${dataset.prompt}${JSON_ARRAY_FORMAT_NOTE}`,
        timeoutMs: options.timeoutMs ?? settings.timeoutMs,
      }
      const comparisonPromptVersion = `${dataset.promptVersion}${COMPARISON_PROMPT_SUFFIX}`
      const estimateCents = settings.price
        ? usdToReservedCents(estimateRequestCostUsd(input.images, input.ocrText, input.prompt, settings.maxOutputTokens, settings.price))
        : budget.maxRequestCents
      const requestPayloadSha256 = sha256Hex(adapter.buildRequestBody(input))

      for (let t = 1; t <= options.trials; t++) {
        options.onProgress?.(`${kind}/${settings.modelId} ${dataset.datasetName} trial ${t}/${options.trials}`)
        const result = await ledger.runWithReservation(pool, estimateCents, async () => {
          executionCount += 1
          const res = await adapter.invoke(input)
          if (res.ok) {
            const chargedCents = usdToReservedCents(res.costUsd)
            const parsed = parseQaResponseWithZod(res.body, dataset.regionIds)
            const billingAllowed = settings.useOpenCode ? res.billingSource === 'balance' : true
            // 実費が事前予約額・1回上限を超えた場合も精算は実費どおり行いつつ、正常比較結果として確定しない
            const costExceeded = chargedCents > estimateCents || chargedCents > budget.maxRequestCents
            const policyRejected = !billingAllowed ? 'billing_source_not_allowed' : costExceeded ? 'request_cost_exceeded' : undefined
            const metrics = policyRejected || !parsed.ok ? null : computeMetrics(parsed.decisions, dataset.expectedStatuses)
            const trialRecord: TrialRecord = {
              datasetName: dataset.datasetName,
              inputManifestSha256: dataset.inputManifestSha256,
              providerKind: kind, modelId: res.modelId, providerLabel: adapter.id,
              promptVersion: comparisonPromptVersion, trial: t, ok: !policyRejected && parsed.ok,
              jsonContractPassed: parsed.ok && !policyRejected,
              ...(parsed.ok ? {} : { zodIssues: parsed.issues }),
              durationMs: res.durationMs, requestId: res.requestId,
              requestBodySha256: res.requestBodySha256, requestPayloadSha256,
              usage: res.usage, costUsd: res.costUsd, priceBookCostUsd: res.priceBookCostUsd ?? null,
              costSource: res.costSource, billingSource: res.billingSource,
              chargedCents,
              ...(policyRejected ? { policyRejected } : {}),
              responseSha256: sha256Hex(res.body), responseBody: res.body,
              metrics,
            }
            return { chargedCents: trialRecord.chargedCents, value: trialRecord }
          }
          const chargedCents = res.ambiguous ? estimateCents : 0
          return {
            chargedCents,
            value: {
              datasetName: dataset.datasetName,
              inputManifestSha256: dataset.inputManifestSha256,
              providerKind: kind, modelId: res.modelId, providerLabel: adapter.id,
              promptVersion: comparisonPromptVersion, trial: t, ok: false,
              jsonContractPassed: false,
              skipOrErrorCode: res.errorClass, errorClass: res.errorClass, httpStatus: res.httpStatus,
              message: res.message, durationMs: res.durationMs, requestId: res.requestId,
              requestBodySha256: res.requestBodySha256 ?? null, requestPayloadSha256,
              costUsd: null, chargedCents, responseSha256: null, metrics: null,
            } satisfies TrialRecord,
          }
        })

        if (!result.reserved) {
          trials.push({
            datasetName: dataset.datasetName, inputManifestSha256: dataset.inputManifestSha256,
            providerKind: kind, modelId: settings.modelId ?? 'unset', providerLabel: adapter.id,
            promptVersion: comparisonPromptVersion, trial: t, ok: false, skipped: true,
            skipOrErrorCode: result.code, jsonContractPassed: false, durationMs: null, requestId: null,
            requestBodySha256: null, requestPayloadSha256, costUsd: null, chargedCents: 0,
            responseSha256: null, metrics: null,
          })
          break // 予算上限到達時は Fail-Closed で当該モデルの後続試行を打ち切る
        }
        trials.push(result.value)
      }
    }
  }

  // モデル別の集計（正解ラベルあり合成データのみ。正解なし実史料は別枠で空のまま保持し混ぜない）
  const modelKeys = [...new Set(trials.map(t => `${t.providerKind}@${t.modelId}`))]
  const modelSummaries = modelKeys.map(key => {
    const list = trials.filter(t => `${t.providerKind}@${t.modelId}` === key)
    const scored = list.filter(t => t.metrics !== null)
    const totalCostUsd = list.reduce((s, t) => s + (t.costUsd ?? 0), 0)
    const durations = list.map(t => t.durationMs).filter((d): d is number => typeof d === 'number')
    const avg = (nums: number[]) => nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null
    return {
      modelKey: key,
      trials: list.length,
      jsonContractPassedCount: list.filter(t => t.jsonContractPassed).length,
      jsonContractPassRate: list.length ? list.filter(t => t.jsonContractPassed).length / list.length : 0,
      totalCostUsd: Number(totalCostUsd.toFixed(8)),
      averageDurationMs: avg(durations),
      averageDetectionRate: avg(scored.map(t => t.metrics!.detectionRate)),
      averageFalseAlarmRate: avg(scored.map(t => t.metrics!.falseAlarmRate)),
      totalAnnotationExact: scored.reduce((s, t) => s + t.metrics!.byCategory.annotationContamination.exactDetected, 0),
      totalAnnotationKnown: scored.reduce((s, t) => s + t.metrics!.byCategory.annotationContamination.total, 0),
      totalOmissionExact: scored.reduce((s, t) => s + t.metrics!.byCategory.omission.exactDetected, 0),
      totalDuplicateExact: scored.reduce((s, t) => s + t.metrics!.byCategory.duplicate.exactDetected, 0),
      totalSubstitutionExact: scored.reduce((s, t) => s + t.metrics!.byCategory.substitution.exactDetected, 0),
      totalUnsureOnErrors: scored.reduce((s, t) => s + t.metrics!.unsureOnErrors, 0),
      errorsMarkedClearTotal: scored.reduce((s, t) => s + t.metrics!.errorsMarkedClear.length, 0),
      billingSources: [...new Set(list.map(t => t.billingSource).filter(Boolean))],
    }
  })

  return {
    generatedAt: new Date().toISOString(),
    kind: 'ocr-qa-08-multi-model-comparison',
    providerSettingsNote: 'モデルID・プロンプト版・入力Manifest・実ペイロードSHA-256・Usage・実請求額を記録',
    executionCount,
    labeledSynthetic: {
      datasets: options.datasets.map(d => ({
        name: d.datasetName, dir: d.dir, promptVersion: d.promptVersion,
        inputManifestSha256: d.inputManifestSha256, regionCount: d.regionIds.length,
      })),
      trials,
      modelSummaries,
    },
    // 正解ラベルのない実史料の集計。実史料は今回送信していないため空。合成結果と混ぜない。
    unlabeledReal: { trials: [] as TrialRecord[], modelSummaries: [] as unknown[], note: '実史料はQA-05許諾外のため未送信' },
  }
}
