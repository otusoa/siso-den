// OCR-QA-08 実接続スモーク（合成画像1枚）。--live 時は独立予算台帳DBを必須とし、DBなしの直接送信経路は持たない。
// 実行例（リポジトリルートから。事前に環境変数へモデルID・キー・予算を設定）:
//   node --env-file-if-exists=.env apps/server/scripts/ocr-qa-08-smoke.ts --kind moonshot
//   node --env-file-if-exists=.env apps/server/scripts/ocr-qa-08-smoke.ts --kind moonshot --live --db-url <予算台帳用DBのURL>
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { Pool } from 'pg'
import { loadBudgetEnvConfig, loadProviderSettings, safeBaseUrlForLog } from '../src/evaluation/providers/config.ts'
import { createOpenAICompatibleAdapter } from '../src/evaluation/providers/openai-compatible.ts'
import { loadLabeledSyntheticDataset, parseQaResponseWithZod, JSON_ARRAY_FORMAT_NOTE } from '../src/evaluation/providers/comparison.ts'
import { createBudgetLedger, globalBudgetLabel, providerBudgetLabel } from '../src/evaluation/providers/budget-ledger.ts'
import { estimateRequestCostUsd, usdToReservedCents } from '../src/evaluation/providers/common.ts'
import { sha256Hex } from '../src/evaluation/providers/guarded-http.ts'
import type { ProviderKind } from '../src/evaluation/providers/types.ts'

function argValue(name: string, fallback?: string) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : fallback
}
const hasFlag = (name: string) => process.argv.includes(name)

const rawKind = argValue('--kind', 'moonshot') as ProviderKind
if (!['moonshot', 'qwen', 'gemini'].includes(rawKind)) {
  console.error('--kind は moonshot / qwen / gemini のいずれかを指定してください')
  process.exit(2)
}
const live = hasFlag('--live')
const datasetDir = resolve(argValue('--dataset', '.data/ocr-qa-04')!)
const timeoutMs = argValue('--timeout-ms') ? Number(argValue('--timeout-ms')) : undefined
const dbUrl = argValue('--db-url') ?? process.env.SISO_QA08_DATABASE_URL ?? process.env.SISO_DATABASE_URL

// ネットワーク・DB接続の前にDB必須条件を検査し、予算ガードを迂回する実行を確実に拒否する
if (live && !dbUrl) {
  console.error('安全上の理由により --live では --db-url または SISO_QA08_DATABASE_URL（siso.budgets を持つ台帳DB）が必須です。DBなしの送信は行いません。')
  process.exit(2)
}

const settings = loadProviderSettings(rawKind)
const budgetEnv = loadBudgetEnvConfig()
const budgetConfig = {
  globalLimitCents: budgetEnv.globalLimitCents,
  providerLimitCents: budgetEnv.providerLimitCents[rawKind],
  maxRequestCents: budgetEnv.maxRequestCents,
  maxRequests: budgetEnv.maxRequests,
}

const dataset = loadLabeledSyntheticDataset(datasetDir)
const page = dataset.regions[0].page
const pageIdx = dataset.pageNumbers.indexOf(page)
if (pageIdx < 0 || !dataset.images[pageIdx]) {
  console.error(`ページ ${page} に対応する青枠画像がデータセット内にありません`)
  process.exit(2)
}
const pageRegions = dataset.regions.filter(r => r.page === page)
const images = [{ ...dataset.images[pageIdx] }] // 対象ページの合成画像1枚（ページ順の仮定に頼らない）

const summaryConfig = {
  providerKind: rawKind, modelId: settings.modelId ?? null, baseUrl: safeBaseUrlForLog(settings.baseUrl),
  useOpenCode: settings.useOpenCode,
  hasApiKey: Boolean(settings.apiKey),
  tokenHelperEnabled: settings.useOpenCodeTokenHelper,
  timeoutMs: timeoutMs ?? settings.timeoutMs,
  maxOutputTokens: settings.maxOutputTokens,
  hasPriceBook: Boolean(settings.price),
  budgetCents: budgetConfig,
  syntheticPage: page, regionCount: pageRegions.length,
  inputManifestSha256: dataset.inputManifestSha256,
}

if (!live) {
  console.log(JSON.stringify({ mode: 'dry-run（外部送信なし。--live には予算台帳DBと予算上限の明示指定が必須）', config: summaryConfig }, null, 2))
  process.exit(0)
}

const pool = new Pool({ connectionString: dbUrl, max: 3 })
try {
  const adapter = createOpenAICompatibleAdapter(rawKind, settings)
  const prompt = `${dataset.prompt}\n対象領域は次のOCRリストにある ${pageRegions.length} 件だけです。指定外の領域IDは返さないでください。${JSON_ARRAY_FORMAT_NOTE}`
  const ocrText = JSON.stringify({ regionList: pageRegions.map(({ id, page: p, box, ocr }) => ({ id, page: p, box, ocr })) })
  const input = { images, ocrText, prompt, timeoutMs: timeoutMs ?? settings.timeoutMs }

  const ledger = createBudgetLedger({ kind: rawKind, config: budgetConfig })
  const estimateCents = settings.price
    ? usdToReservedCents(estimateRequestCostUsd(images, ocrText, prompt, settings.maxOutputTokens, settings.price))
    : budgetConfig.maxRequestCents

  const readBudgets = async () => {
    const { rows } = await pool.query('select label, used_cents, reserved_cents from siso.budgets where label in ($1, $2)', [globalBudgetLabel(), providerBudgetLabel(rawKind)])
    const row = rows.find(r => r.label === globalBudgetLabel())
    return row ? { used: Number(row.used_cents), reserved: Number(row.reserved_cents) } : null
  }

  const before = await readBudgets()
  const wrapped = await ledger.runWithReservation(pool, estimateCents, async () => {
    const res = await adapter.invoke(input)
    const chargedCents = res.ok ? usdToReservedCents(res.costUsd) : (res.ambiguous ? estimateCents : 0)
    const billingAllowed = settings.useOpenCode ? res.ok && res.billingSource === 'balance' : true
    const costExceeded = res.ok && (chargedCents > estimateCents || chargedCents > budgetConfig.maxRequestCents)
    const policyRejected = res.ok && !billingAllowed
      ? 'billing_source_not_allowed'
      : costExceeded ? 'request_cost_exceeded' : undefined
    return { chargedCents, value: { res, policyRejected } }
  })
  const after = await readBudgets()

  if (!wrapped.reserved) {
    console.log(JSON.stringify({ mode: 'live', succeeded: false, rejectedBeforeSend: true, reason: wrapped.code, config: summaryConfig }, null, 2))
    process.exit(0)
  }

  const { res, policyRejected } = wrapped.value
  const parsed = res.ok ? parseQaResponseWithZod(res.body, pageRegions.map(r => r.id)) : null
  const checks = {
    apiAuthSucceeded: res.ok && !policyRejected,
    imageInputAccepted: res.ok,
    ocrTextSentTogether: ocrText.includes(pageRegions[0].id),
    normalResponseReceived: res.ok && res.body.length > 0,
    jsonResponseValidatedByZod: Boolean(parsed?.ok),
    zodIssues: parsed && !parsed.ok ? parsed.issues : [],
    usageRetrieved: res.ok && res.usage.inputTokens > 0,
    actualCostUsdRecorded: res.ok ? res.costUsd : null,
    costSource: res.ok ? res.costSource : null,
    billingSource: res.ok ? res.billingSource : null,
    billingSourceAllowed: !policyRejected || policyRejected !== 'billing_source_not_allowed',
    durationMs: res.durationMs,
    requestId: res.requestId,
    errorClass: res.ok ? null : res.errorClass,
    errorMessage: res.ok ? null : res.message,
    policyRejected: policyRejected ?? null,
  }
  const succeeded = !policyRejected && checks.apiAuthSucceeded && checks.normalResponseReceived && checks.jsonResponseValidatedByZod && checks.usageRetrieved

  const report = {
    recordedAt: new Date().toISOString(),
    mode: 'real_provider_single_image_smoke',
    succeeded,
    config: summaryConfig,
    requestBodySha256: sha256Hex(adapter.buildRequestBody(input)),
    checks,
    budgetLedger: { before, after },
    responseBody: res.body !== undefined ? res.body : null,
  }

  const outPath = argValue('--out')
  if (outPath) {
    mkdirSync(dirname(resolve(outPath)), { recursive: true })
    writeFileSync(resolve(outPath), JSON.stringify(report, null, 2), 'utf8')
  }
  console.log(JSON.stringify(report, null, 2))
} finally {
  await pool.end()
}
