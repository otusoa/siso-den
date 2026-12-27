// OCR-QA-09-B/C 独立反復・判定安定性と読み候補品質の比較スクリプト（Qwen 3.8 Flash と Kimi K3.1 Pro のみ）。
// ドライラン（既定・課金なし・モデル送信なし。OpenCodeモデルカタログ照会と費用見積のみ）:
//   node --env-file-if-exists=.env apps/server/scripts/ocr-qa-09-run.ts --trials 5 --out .data/ocr-qa-09-comparison.json
// 実実行（--allow-live と隔離DB・QA-09の固定実験条件の環境変数が必須。結果不明やHTTP失敗で自動再送しない）:
//   node --env-file-if-exists=.env apps/server/scripts/ocr-qa-09-run.ts --allow-live --trials 5 --db-url <ISOLATED_DB_URL> --out .data/ocr-qa-09-comparison.json
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { OPENCODE_ENDPOINTS, loadBudgetEnvConfig, loadProviderSettings, resolveApiKey, safeBaseUrlForLog } from '../src/evaluation/providers/config.ts'
import { createOpenAICompatibleAdapter } from '../src/evaluation/providers/openai-compatible.ts'
import { createBudgetLedger } from '../src/evaluation/providers/budget-ledger.ts'
import { estimateRequestCostUsd, usdToReservedCents } from '../src/evaluation/providers/common.ts'
import { sha256Hex } from '../src/evaluation/providers/guarded-http.ts'
import { parseQaResponseWithZod } from '../src/evaluation/providers/comparison.ts'
import {
  QA09_MANIFEST_SHA256, buildQa09CallInput, computeQa09TrialMetrics, loadQa09Dataset, summarizeQa09ModelTrials,
  type Qa09Dataset,
} from '../src/evaluation/providers/qa09.ts'
import type { PriceBook, ProviderKind } from '../src/evaluation/providers/types.ts'
import type { QaDecision } from '../src/evaluation/providers/comparison.ts'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const argValue = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : fallback
}
const hasFlag = (name: string) => process.argv.includes(name)
function exitReject(message: string): never { console.error(message); process.exit(2) }

// 今回の主要比較対象は Qwen と Kimi のみ。Gemini は指定しても拒否する（課金対象の意図しない拡大を防ぐ）。
const kindsRaw = (argValue('--kinds', 'qwen,moonshot')!).split(',').map(s => s.trim()).filter(Boolean) as ProviderKind[]
if (kindsRaw.some(k => k !== 'moonshot' && k !== 'qwen')) exitReject('QA-09の比較対象は moonshot (Kimi) と qwen (Qwen) のみ指定可能です')
const kinds: ProviderKind[] = ['qwen', 'moonshot'].filter(k => kindsRaw.includes(k))
const trialsCount = Number(argValue('--trials', '5'))
if (!Number.isSafeInteger(trialsCount) || trialsCount <= 0 || trialsCount > 20) exitReject('--trials は 1〜20 の整数を指定してください')

const datasetDir = resolve(repoRoot, argValue('--dataset', '.data/ocr-qa-09')!)
const dataset: Qa09Dataset = loadQa09Dataset(datasetDir)
if (dataset.inputManifestSha256 !== QA09_MANIFEST_SHA256) throw new Error('dataset_manifest_pin_mismatch')

const outPath = resolve(repoRoot, argValue('--out', '.data/ocr-qa-09-comparison.json')!)
// 別条件での独立した再実験を行う場合に予算台帳ラベルの接頭辞を変える（既定は従来どおり 'qa09'）
const ledgerPrefix = argValue('--ledger-prefix', 'qa09')!
if (!/^[a-z0-9-]{1,24}$/.test(ledgerPrefix)) exitReject('--ledger-prefix は英小文字・数字・ハイフンの1〜24文字で指定してください')
const live = hasFlag('--allow-live')
const budgetEnv = loadBudgetEnvConfig()

// .env に SISO_QA08_TIMEOUT_MS= のように空文字で置かれていても Number('')=0 にならないよう正の整数のみ採用する
const timeoutArg = argValue('--timeout-ms') ?? process.env.SISO_QA08_TIMEOUT_MS ?? ''
const timeoutMs = timeoutArg.trim() !== '' && Number(timeoutArg) > 0 ? Number(timeoutArg) : 180000
if (!Number.isFinite(timeoutMs) || timeoutMs < 10_000) exitReject('timeoutMs は 10000 ミリ秒以上の正の数を指定してください')

// 両モデルで maxOutputTokens を同一に揃える（出力契約・生成条件の公平性）
const commonMaxOutputTokens = Number(argValue('--max-output-tokens', '8192'))
if (!Number.isSafeInteger(commonMaxOutputTokens) || commonMaxOutputTokens <= 0) exitReject('--max-output-tokens は正の整数を指定してください')

const EXPECTED_MODEL_BY_KIND: Record<'qwen' | 'moonshot', string> = { qwen: 'qwen3.8-flash', moonshot: 'kimi-k3.1-pro' }

// 実送信時は事前に全条件を検証し、1つでもズレがあればネットワーク通信（カタログ照会すら不要）より前に拒否する。
if (live) {
  if (kinds.length !== 2 || trialsCount !== 5) exitReject('実比較は qwen と moonshot 両方・各 --trials 5 固定です')
  if (process.env.SISO_EVALUATION_USE_OPENCODE !== 'true') exitReject('OpenCode従量課金経路（SISO_EVALUATION_USE_OPENCODE=true）のみ許可します')
  for (const kind of kinds) {
    const s = loadProviderSettings(kind)
    if (s.baseUrl.replace(/\/+$/, '') !== OPENCODE_ENDPOINTS[kind].replace(/\/+$/, '')) exitReject(`${kind}: 公式OpenCodeゲートウェイURLと一致しません`)
    if (s.modelId !== EXPECTED_MODEL_BY_KIND[kind]) exitReject(`${kind}: モデルIDは ${EXPECTED_MODEL_BY_KIND[kind]} 固定です`)
    if (s.temperature !== undefined) exitReject(`${kind}: temperature は省略（未設定）である必要があります`)
    if (s.jsonObjectMode) exitReject(`${kind}: SISO_QA08_JSON_OBJECT_MODE は false である必要があります`)
  }
  if (budgetEnv.globalLimitCents <= 0 || budgetEnv.globalLimitCents > 100) exitReject('全体予算は 0超〜100セント（1 USD）以内で設定してください')
  if (budgetEnv.maxRequests !== 10) exitReject('SISO_QA08_MAX_REQUESTS は 10（計画実行回数と一致する上限）を指定してください')
  if (budgetEnv.maxRequestCents <= 0 || budgetEnv.maxRequestCents > 25) exitReject('1回上限は 0超〜25セント（0.25 USD）以内で設定してください')
}

// DB URL 検証もカタログ照会・予算台帳接続より前に完了させる
const dbUrl = argValue('--db-url') ?? process.env.SISO_QA09_DATABASE_URL
if (live) {
  if (!dbUrl) exitReject('実比較では独立予算台帳のため --db-url または SISO_QA09_DATABASE_URL を指定してください')
  // 開発用・製品用DB URLとの同一接続や非検証DB名への接続を拒否する
  const canonical = (u: string) => { const x = new URL(u); return `${x.protocol}//${x.host}${x.pathname}` }
  let parsedDb: URL
  try { parsedDb = new URL(dbUrl) } catch { exitReject('--db-url が不正なURLです') }
  for (const devUrl of [process.env.SISO_DATABASE_URL, process.env.SISO_POC_DATABASE_URL]) {
    if (devUrl && canonical(devUrl) === canonical(dbUrl)) exitReject('開発用・製品用データベースURLと一致するため拒否しました')
  }
  if (!['/siso_qa08_live', '/siso_qa09_live'].includes(parsedDb.pathname)) {
    exitReject('QA-09で許可する隔離検証DB名（siso_qa08_live または siso_qa09_live）以外のDBには接続しません')
  }
}

const targets = kinds.map(kind => {
  const settings = { ...loadProviderSettings(kind), maxOutputTokens: commonMaxOutputTokens }
  const adapter = createOpenAICompatibleAdapter(kind, settings)
  return { kind, settings, adapter }
})
const input = buildQa09CallInput(dataset, timeoutMs)
const promptVersion = `${dataset.promptVersion}+json-array-v1`

// OpenCode無料カタログからモデルの存在・画像入力対応・公称料金を取得し、見積用 PriceBook を作る
type CatalogInfo = { modelId: string; inCatalog: boolean; supportsImageInput: boolean; price?: PriceBook }
const catalogInfoByKind: Partial<Record<ProviderKind, CatalogInfo>> = {}
const firstOpenCode = targets.find(t => t.settings.useOpenCode)
if (firstOpenCode) {
  const token = resolveApiKey(firstOpenCode.settings)
  if (token) {
    try {
      const origin = new URL(firstOpenCode.settings.baseUrl).origin
      const r = await fetch(`${origin}/inference/v1/models`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) })
      if (r.ok) {
        const j = await r.json() as Record<string, any>
        const list: Record<string, any>[] = j.data || j.models || j
        for (const t of targets) {
          const m = list.find(x => x.id === t.settings.modelId)
          const modalities: string[] = m?.modalities?.input ?? []
          const inP = m?.cost?.text?.input?.price
          const outP = m?.cost?.text?.output?.price
          const price: PriceBook | undefined = typeof inP === 'number' && typeof outP === 'number'
            ? { version: 'opencode-catalog-2026-12-28', inputUsdPerMillion: inP, outputUsdPerMillion: outP }
            : undefined
          catalogInfoByKind[t.kind] = {
            modelId: t.settings.modelId ?? '', inCatalog: Boolean(m),
            supportsImageInput: modalities.some(x => String(x).startsWith('image/')),
            ...(price ? { price } : {}),
          }
        }
      }
    } catch { /* ドライランでは未取得をそのまま記録 */ }
  }
}

const estimates = targets.map(t => {
  const price = t.settings.price ?? catalogInfoByKind[t.kind]?.price
  const estimateUsd = price
    ? estimateRequestCostUsd(input.images, input.ocrText, input.prompt, t.settings.maxOutputTokens, price)
    : null
  const estimateCents = estimateUsd !== null ? usdToReservedCents(estimateUsd) : budgetEnv.maxRequestCents
  return {
    kind: t.kind, modelId: t.settings.modelId ?? null, baseUrl: safeBaseUrlForLog(t.settings.baseUrl),
    maxOutputTokens: t.settings.maxOutputTokens, estimateCents,
    plannedTrialsEstimateUpperUsd: Number(((estimateCents * trialsCount) / 100).toFixed(4)),
    catalog: catalogInfoByKind[t.kind] ?? null,
    requestPayloadSha256: sha256Hex(t.adapter.buildRequestBody(input)),
  }
})
const budgetSummary = {
  globalLimitUsd: budgetEnv.globalLimitCents / 100,
  providerLimitUsd: { moonshot: budgetEnv.providerLimitCents.moonshot / 100, qwen: budgetEnv.providerLimitCents.qwen / 100, gemini: 0 },
  maxRequestUsd: budgetEnv.maxRequestCents / 100,
  maxRequests: budgetEnv.maxRequests,
}
const plannedUpperSumUsd = Number(estimates.reduce((s, e) => s + e.plannedTrialsEstimateUpperUsd, 0).toFixed(4))
// 見積が全体・Provider別予算や1回上限を超える場合は「事前に報告して送信しない」を実実行でも強制する
const costEstimateExceedsBudget = budgetEnv.globalLimitCents <= 0
  || estimates.some(e => e.estimateCents <= 0 || e.estimateCents > budgetEnv.maxRequestCents)
  || estimates.some(e => e.plannedTrialsEstimateUpperUsd > budgetSummary.providerLimitUsd[e.kind as 'moonshot' | 'qwen'])
  || plannedUpperSumUsd > budgetSummary.globalLimitUsd

const conditions = {
  datasetName: dataset.datasetName,
  inputManifestSha256: dataset.inputManifestSha256,
  ocrTextSha256: sha256Hex(input.ocrText),
  promptSha256: sha256Hex(input.prompt),
  promptVersion,
  labelsFileSha256: dataset.inputFilesSha256['labels.json'],
  requestFileSha256: dataset.inputFilesSha256['request.json'],
  reviewImageSha256: Object.fromEntries(dataset.pageNumbers.map((p, idx) => [`review-${p}.png`, sha256Hex(Buffer.from(dataset.images[idx].base64, 'base64'))])),
  regionIds: dataset.regionIds,
  timeoutMs,
  temperature: Object.fromEntries(targets.map(t => [t.kind, t.settings.temperature ?? 'omitted'])),
  maxOutputTokens: commonMaxOutputTokens,
  executionSchedule: 'ラウンドt=1..5ごとに qwen -> moonshot の順で交互実行（各呼出しはステートレスで過去応答を渡さない）',
}

if (!live) {
  console.log(JSON.stringify({
    mode: 'dry-run（モデルへの外部送信なし。カタログ照会と事前費用見積のみ）',
    manifestPinMatch: dataset.inputManifestSha256 === QA09_MANIFEST_SHA256,
    regionCount: dataset.regionIds.length,
    promptVersion, conditions,
    budgetSummary, estimates, plannedUpperSumUsd,
    costEstimateExceedsBudget,
  }, null, 2))
  process.exit(costEstimateExceedsBudget && process.argv.includes('--strict-estimate') ? 3 : 0)
}

if (costEstimateExceedsBudget) {
  console.error(JSON.stringify({ error: 'cost_estimate_exceeds_budget_preflight', estimates, budgetSummary, plannedUpperSumUsd }))
  exitReject('費用見積が予算・1回上限を超過するため実送信前に停止しました')
}

const pool = new Pool({ connectionString: dbUrl!, max: 4 })

type AnyTrialRecord = {
  providerKind: ProviderKind
  modelId: string
  httpOk: boolean
  ok: boolean
  jsonContractPassed: boolean
  policyRejected?: string
  skipped?: boolean
  costUsd: number | null
  durationMs: number | null
  chargedCents: number
  metrics: ReturnType<typeof computeQa09TrialMetrics> | null
  decisions?: QaDecision[]
  [key: string]: unknown
}
const allTrials: AnyTrialRecord[] = []
let abortReason: string | null = null

// complete は「予定した両モデル×5試行がスキップなしで実行され、中断理由がない場合」のみ true にする
const isCompleteAllScheduled = () => !abortReason && targets.every(
  t => allTrials.filter(r => r.providerKind === t.kind && !r.skipped).length === trialsCount,
)

const writeReport = () => {
  const modelSummaries = targets.map(t => {
    const list = allTrials.filter(r => r.providerKind === t.kind)
    return {
      providerKind: t.kind,
      modelId: t.settings.modelId,
      providerLabel: t.adapter.id,
      ...summarizeQa09ModelTrials(list, dataset),
      billingSources: [...new Set(list.map(r => r.billingSource).filter(Boolean))],
    }
  })
  const full = {
    generatedAt: new Date().toISOString(),
    kind: 'ocr-qa-09-old-character-variant-stability-comparison',
    complete: isCompleteAllScheduled(),
    aborted: Boolean(abortReason),
    abortReason,
    conditions,
    budgetConfig: budgetSummary,
    estimates,
    labeledSynthetic: { trials: allTrials, modelSummaries },
    // 実史料は一切送信していない。正解なし実史料の集計枠は常に空にして混ぜない。
    unlabeledReal: { trials: [] as unknown[], modelSummaries: [] as unknown[], note: '合成史料のみの検証のため実史料未送信' },
  }
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(full, null, 2), 'utf8')
}

const ledgers = new Map<ProviderKind, ReturnType<typeof createBudgetLedger>>()
const haltedKinds = new Set<ProviderKind>()
let globalStop = false

try {
  for (const target of targets) {
    ledgers.set(target.kind, createBudgetLedger({
      kind: target.kind,
      config: {
        globalLimitCents: budgetEnv.globalLimitCents,
        providerLimitCents: budgetEnv.providerLimitCents[target.kind],
        maxRequestCents: budgetEnv.maxRequestCents,
        maxRequests: budgetEnv.maxRequests,
      },
      globalLabel: `${ledgerPrefix}:budget:global`,
      providerLabel: `${ledgerPrefix}:budget:provider:${target.kind}`,
    }))
  }

  // 時間帯による偏りを減らすため、trial ラウンドを外側にして両モデルを交互に実行する（各試行は独立・過去応答を与えない）
  for (let t = 1; t <= trialsCount; t++) {
    for (const target of targets) {
      if (globalStop || haltedKinds.has(target.kind)) continue
      const { kind, settings, adapter } = target
      const ledger = ledgers.get(kind)!
      const est = estimates.find(e => e.kind === kind)!
      const estimateCents = est.estimateCents

      console.error(`[progress] round ${t}/${trialsCount} ${kind}/${settings.modelId}（同一画像・同一プロンプト・正解非開示）`)
      const result = await ledger.runWithReservation(pool, estimateCents, async () => {
        const res = await adapter.invoke({ ...input, expectedBodySha256: est.requestPayloadSha256, timeoutMs })
        if (res.ok) {
          const chargedCents = usdToReservedCents(res.costUsd)
          const parsed = parseQaResponseWithZod(res.body, dataset.regionIds)
          const billingAllowed = settings.useOpenCode ? res.billingSource === 'balance' : true
          // 費用で除外するのは実費がハードの1回上限を超えた場合のみ。事前見積超過は警告フラグに留め選択バイアスを防ぐ
          const costExceededHard = chargedCents > budgetEnv.maxRequestCents
          const policyRejected = !billingAllowed ? 'billing_source_not_allowed' : costExceededHard ? 'request_cost_exceeded' : undefined
          const estimateExceeded = chargedCents > estimateCents
          const metrics = policyRejected || !parsed.ok ? null : computeQa09TrialMetrics(parsed.decisions, dataset.labels)
          const rec: AnyTrialRecord = {
            providerKind: kind, modelId: res.modelId, providerLabel: adapter.id,
            datasetName: dataset.datasetName, promptVersion,
            trial: t, httpOk: true, ok: !policyRejected && parsed.ok,
            jsonContractPassed: parsed.ok,
            ...(parsed.ok ? { decisions: parsed.decisions } : { zodIssues: parsed.issues }),
            durationMs: res.durationMs, requestId: res.requestId,
            requestBodySha256: res.requestBodySha256, requestPayloadSha256: est.requestPayloadSha256,
            usage: res.usage, maxOutputTokenHitSuspected: (res.usage.outputTokens ?? 0) >= settings.maxOutputTokens,
            costUsd: res.costUsd, costSource: res.costSource, billingSource: res.billingSource,
            estimateCents, estimateExceeded, chargedCents,
            ...(policyRejected ? { policyRejected } : {}),
            responseSha256: sha256Hex(res.body), responseBody: res.body,
            metrics,
          }
          return { chargedCents, value: rec }
        }
        // HTTPレベルの失敗。結果不明（ambiguous）なら到達・課金を否定しないよう事前予約額を保守計上する
        const chargedCents = res.ambiguous ? estimateCents : 0
        const rec: AnyTrialRecord = {
          providerKind: kind, modelId: settings.modelId ?? 'unset', providerLabel: adapter.id,
          datasetName: dataset.datasetName, promptVersion,
          trial: t, httpOk: false, ok: false, jsonContractPassed: false,
          skipOrErrorCode: res.errorClass, errorClass: res.errorClass, httpStatus: res.httpStatus, message: res.message,
          ambiguous: res.ambiguous,
          durationMs: res.durationMs, requestId: res.requestId,
          requestBodySha256: res.requestBodySha256 ?? null, requestPayloadSha256: est.requestPayloadSha256,
          costUsd: null, billingSource: null, estimateCents, chargedCents,
          responseSha256: res.body ? sha256Hex(res.body) : null, responseBody: res.body ?? null, metrics: null,
        }
        return { chargedCents, value: rec }
      })

      if (!result.reserved) {
        allTrials.push({
          providerKind: kind, modelId: settings.modelId ?? 'unset', httpOk: false, ok: false, skipped: true,
          skipOrErrorCode: result.code, jsonContractPassed: false,
          datasetName: dataset.datasetName, promptVersion,
          trial: t, durationMs: null, requestId: null, requestPayloadSha256: est.requestPayloadSha256,
          costUsd: null, chargedCents: 0, metrics: null,
        })
        // 予算不足・回数上限到達は Fail-Closed で全モデルの後続送信を停止（自動再送なし）
        abortReason ??= `budget_or_count_denied:${result.code}`
        globalStop = true
        writeReport()
        break
      }
      allTrials.push(result.value)
      writeReport()

      const v = result.value
      if (v.policyRejected === 'billing_source_not_allowed') {
        abortReason ??= `billing_source_not_allowed:${kind}`
        globalStop = true
      } else if (v.policyRejected === 'request_cost_exceeded') {
        abortReason ??= `request_cost_exceeded:${kind}`
        haltedKinds.add(kind)
      } else if (!v.httpOk) {
        // 非課金確定のHTTP拒否でも当該モデルは打ち切り（自動再送なし）。
        // 輸送到達が不明な失敗（タイムアウト・切断・5xx等、httpStatus !== 200）だけは課金・重複実行防止のため全体を即停止する。
        // HTTP 200の empty_response は到達が確定しており費用も保守計上済みのため、当該モデルのみ打ち切って他モデルの独立予定試行は継続する。
        haltedKinds.add(kind)
        abortReason ??= `http_failure_stop_model:${kind}:${v.errorClass}`
        if (v.ambiguous === true && v.httpStatus !== 200) {
          abortReason = `ambiguous_transport_failure_stop_all:${kind}:${v.errorClass}`
          globalStop = true
        }
      }
    }
  }
  writeReport()
} finally {
  await pool.end()
}

const summaryOnly = {
  outPath,
  complete: isCompleteAllScheduled(),
  abortReason,
  trials: allTrials.map(r => ({
    model: `${r.providerKind}@${r.modelId}`, trial: r.trial, httpOk: r.httpOk, ok: r.ok, jsonContractPassed: r.jsonContractPassed,
    policyRejected: r.policyRejected, skipOrErrorCode: r.skipOrErrorCode, durationMs: r.durationMs, costUsd: r.costUsd, chargedCents: r.chargedCents,
  })),
  modelSummaries: targets.map(t => {
    const list = allTrials.filter(r => r.providerKind === t.kind)
    const s = summarizeQa09ModelTrials(list, dataset)
    return {
      modelId: t.settings.modelId, http200: s.http200CompletedCount, jsonPassRate: s.jsonContractPassRate, scoredTrials: s.scoredTrials,
      anomalyExactPrimary: s.pooledKnownAnomalyExactPrimary, falseAlarm: s.pooledFalseAlarmRate,
      variantId: s.pooledVariantIdentification, case7Unsure: s.pooledUnsureOnDegraded,
      agreement: s.agreement, totalCostUsd: s.actualCostUsdTotal, avgDurationMs: s.averageDurationMs,
    }
  }),
}
console.log(JSON.stringify(summaryOnly, null, 2))
