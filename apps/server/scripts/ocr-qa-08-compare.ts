// OCR-QA-08 マルチモデル比較スクリプト（QA-01〜04の正解ラベル付き合成データのみ）。
// ドライラン（外部送信なし・モデルカタログで対応と料金を確認）:
//   node --env-file-if-exists=.env apps/server/scripts/ocr-qa-08-compare.ts --kinds moonshot,qwen,gemini
// 実実行（--allow-live と予算環境変数が必須。--db-url に予算台帳用のsiso.budgetsを持つDBを指定）:
//   node --env-file-if-exists=.env apps/server/scripts/ocr-qa-08-compare.ts --allow-live --kinds moonshot,qwen,gemini --datasets .data/ocr-qa-04 --trials 1 --db-url <DB_URL> --out .data/ocr-qa-08-comparison.json
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { Pool } from 'pg'
import { loadBudgetEnvConfig, loadProviderSettings, safeBaseUrlForLog } from '../src/evaluation/providers/config.ts'
import { createOpenAICompatibleAdapter } from '../src/evaluation/providers/openai-compatible.ts'
import { loadLabeledSyntheticDataset, runComparison } from '../src/evaluation/providers/comparison.ts'
import { resolveApiKey } from '../src/evaluation/providers/config.ts'
import type { ProviderKind } from '../src/evaluation/providers/types.ts'

function argValue(name: string, fallback?: string) {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : fallback
}
const hasFlag = (name: string) => process.argv.includes(name)

const kinds = (argValue('--kinds', 'moonshot,qwen,gemini')!).split(',').map(s => s.trim()).filter(Boolean) as ProviderKind[]
for (const k of kinds) {
  if (!['moonshot', 'qwen', 'gemini'].includes(k)) { console.error(`不正なkind: ${k}`); process.exit(2) }
}
const datasetsArg = argValue('--datasets', argValue('--dataset', '.data/ocr-qa-04'))!
const datasetDirs = datasetsArg.split(',').map(s => resolve(s.trim())).filter(Boolean)
const datasets = datasetDirs.map(loadLabeledSyntheticDataset)
const trials = Number(argValue('--trials', '1'))
const live = hasFlag('--allow-live')
const budgetEnv = loadBudgetEnvConfig()

const targets = kinds.map(kind => {
  const settings = loadProviderSettings(kind)
  return { kind, settings, adapter: createOpenAICompatibleAdapter(kind, settings) }
})

// OpenCode利用時は無料のモデルカタログで、モデルの存在・画像入力対応・公称単価を送信前に確認する
const catalogChecks: Record<string, unknown>[] = []
if (targets.some(t => t.settings.useOpenCode)) {
  const firstSettings = targets[0].settings
  const token = resolveApiKey(firstSettings)
  if (token) {
    try {
      const origin = new URL(firstSettings.baseUrl).origin
      const r = await fetch(`${origin}/inference/v1/models`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) })
      if (r.ok) {
        const j = await r.json() as Record<string, any>
        const list: Record<string, any>[] = j.data || j.models || j
        for (const t of targets) {
          const m = list.find(x => x.id === t.settings.modelId)
          const modalities: string[] = m?.modalities?.input ?? m?.modality?.input ?? []
          catalogChecks.push({
            providerKind: t.kind, modelId: t.settings.modelId ?? null, inCatalog: Boolean(m),
            supportsImageInput: modalities.some(x => String(x).startsWith('image/')),
            catalogCost: m?.cost?.text ? { inputUsdPerMillion: m.cost.text.input?.price, outputUsdPerMillion: m.cost.text.output?.price } : null,
          })
        }
      } else {
        catalogChecks.push({ catalogHttpStatus: r.status })
      }
    } catch (e) {
      catalogChecks.push({ catalogError: e instanceof Error ? e.message : String(e) })
    }
  }
}

const outPath = resolve(argValue('--out', '.data/ocr-qa-08-comparison.json')!)
const budgetSummary = {
  globalLimitUsd: budgetEnv.globalLimitCents / 100,
  providerLimitUsd: { moonshot: budgetEnv.providerLimitCents.moonshot / 100, qwen: budgetEnv.providerLimitCents.qwen / 100, gemini: budgetEnv.providerLimitCents.gemini / 100 },
  maxRequestUsd: budgetEnv.maxRequestCents / 100,
  maxRequests: budgetEnv.maxRequests,
}

if (!live) {
  console.log(JSON.stringify({
    mode: 'dry-run（外部モデルへは未送信。モデルカタログのみ照会）',
    catalogChecks, budgetSummary,
    models: targets.map(t => ({ kind: t.kind, modelId: t.settings.modelId ?? null, baseUrl: safeBaseUrlForLog(t.settings.baseUrl), hasKeyOrHelper: Boolean(t.settings.apiKey || t.settings.useOpenCodeTokenHelper) })),
    datasets: datasets.map(d => ({ name: d.datasetName, regions: d.regionIds.length, promptVersion: d.promptVersion, inputManifestSha256: d.inputManifestSha256 })),
  }, null, 2))
  process.exit(0)
}

const dbUrl = argValue('--db-url') ?? process.env.SISO_QA08_DATABASE_URL ?? process.env.SISO_DATABASE_URL
if (!dbUrl) {
  console.error('実比較では独立予算台帳（siso.budgets）のため --db-url または SISO_QA08_DATABASE_URL を指定してください')
  process.exit(2)
}
const pool = new Pool({ connectionString: dbUrl, max: 4 })
try {
  // 既存の出力ファイルがあれば累積実行回数を引き継ぎ、再実行による回数上限のリセットを防ぐ
  let initialExecutionCount = 0
  if (existsSync(outPath)) {
    try { initialExecutionCount = Number(JSON.parse(readFileSync(outPath, 'utf8')).executionCount ?? 0) || 0 } catch { /* 破損時は0から */ }
  }
  const report = await runComparison({
    pool,
    targets: targets.map(t => ({ ...t, settings: t.settings })),
    datasets, trials, allowLive: true,
    budget: {
      globalLimitCents: budgetEnv.globalLimitCents,
      providerLimitCents: budgetEnv.providerLimitCents,
      maxRequestCents: budgetEnv.maxRequestCents,
      maxRequests: budgetEnv.maxRequests,
    },
    initialExecutionCount,
    onProgress: msg => console.error(`[progress] ${msg}`),
  })
  const full = { ...report, budgetConfig: budgetSummary, catalogChecks }
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(full, null, 2), 'utf8')
  console.log(JSON.stringify({ outPath, modelSummaries: report.labeledSynthetic.modelSummaries, trials: report.labeledSynthetic.trials.map(t => ({
    model: `${t.providerKind}@${t.modelId}`, dataset: t.datasetName, trial: t.trial, ok: t.ok, skipped: t.skipped,
    skipOrErrorCode: t.skipOrErrorCode, jsonContractPassed: t.jsonContractPassed, durationMs: t.durationMs, costUsd: t.costUsd, chargedCents: t.chargedCents,
  })) }, null, 2))
} finally {
  await pool.end()
}
