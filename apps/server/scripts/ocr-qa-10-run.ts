// OCR-QA-10: 合成データだけを使用する独立したA/B比較。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { OPENCODE_ENDPOINTS, loadBudgetEnvConfig, loadProviderSettings, resolveApiKey } from '../src/evaluation/providers/config.ts'
import { createOpenAICompatibleAdapter } from '../src/evaluation/providers/openai-compatible.ts'
import { createBudgetLedger } from '../src/evaluation/providers/budget-ledger.ts'
import { estimateRequestCostUsd, usdToReservedCents } from '../src/evaluation/providers/common.ts'
import { sha256Hex } from '../src/evaluation/providers/guarded-http.ts'
import { JSON_ARRAY_FORMAT_NOTE, parseQaResponseWithZod, type QaDecision } from '../src/evaluation/providers/comparison.ts'
import { QA09_MANIFEST_SHA256, buildQa09CallInput, computeQa09TrialMetrics, loadQa09Dataset, summarizeQa09ModelTrials } from '../src/evaluation/providers/qa09.ts'
import { buildQa10Prompt, QA10_PROMPT_VERSION } from '../src/evaluation/providers/qa10-prompt.ts'
import { computeQa10Metrics } from '../src/evaluation/providers/qa10-metrics.ts'
import type { PriceBook, ProviderKind } from '../src/evaluation/providers/types.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const dataset = loadQa09Dataset(resolve(root, '.data/ocr-qa-09'))
if (dataset.inputManifestSha256 !== QA09_MANIFEST_SHA256) throw new Error('manifest_mismatch')
const live = process.argv.includes('--allow-live')
const resume = process.argv.includes('--resume')
const budget = loadBudgetEnvConfig()
const rounds = 1
const timeoutMs = 240_000
const maxOutputTokens = 12_288
const kinds = ['qwen', 'moonshot'] as const
const modelIds = { qwen: 'qwen3.8-flash', moonshot: 'kimi-k3.1-pro' }
const inputs = {
  A: buildQa09CallInput(dataset, timeoutMs),
  B: { ...buildQa09CallInput(dataset, timeoutMs), prompt: buildQa10Prompt(dataset.prompt, JSON_ARRAY_FORMAT_NOTE) },
}
const targets = kinds.map(kind => {
  const settings = { ...loadProviderSettings(kind), maxOutputTokens }
  if (!settings.useOpenCode || settings.baseUrl.replace(/\/+$/, '') !== OPENCODE_ENDPOINTS[kind] || settings.modelId !== modelIds[kind] || settings.temperature !== undefined || settings.jsonObjectMode || settings.price) throw new Error(`invalid_settings:${kind}`)
  return { kind, settings, adapter: createOpenAICompatibleAdapter(kind, settings) }
})
if (budget.globalLimitCents !== 100 || budget.maxRequests !== 4 || budget.maxRequestCents <= 0 || budget.maxRequestCents > 25 || kinds.some(k => budget.providerLimitCents[k] <= 0)) throw new Error('invalid_budget')
const dbUrl = process.env.SISO_QA09_DATABASE_URL
if (live) {
  if (!dbUrl) throw new Error('isolated_database_required')
  const parsed = new URL(dbUrl)
  if (!['/siso_qa08_live', '/siso_qa09_live'].includes(parsed.pathname)) throw new Error('invalid_database')
  for (const u of [process.env.SISO_DATABASE_URL, process.env.SISO_POC_DATABASE_URL]) {
    if (u) { const d = new URL(u); if (`${d.protocol}//${d.host}${d.pathname}` === `${parsed.protocol}//${parsed.host}${parsed.pathname}`) throw new Error('development_database_forbidden') }
  }
}
const token = resolveApiKey(targets[0].settings)
if (!token) throw new Error('catalog_credentials_unavailable')
const catalogResponse = await fetch('https://opencode.ai/inference/v1/models', { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) })
if (!catalogResponse.ok) throw new Error('catalog_unavailable')
const catalogBody = await catalogResponse.json() as { data?: Record<string, any>[]; models?: Record<string, any>[] }
const catalog = catalogBody.data ?? catalogBody.models
if (!Array.isArray(catalog)) throw new Error('invalid_catalog')
const estimates = targets.flatMap(t => {
  const model = catalog.find(m => m.id === t.settings.modelId)
  const inputPrice = model?.cost?.text?.input?.price
  const outputPrice = model?.cost?.text?.output?.price
  if (!model?.modalities?.input?.some((m: string) => m.startsWith('image/')) || typeof inputPrice !== 'number' || typeof outputPrice !== 'number' || !Number.isFinite(inputPrice) || !Number.isFinite(outputPrice) || inputPrice <= 0 || outputPrice <= 0) throw new Error(`invalid_catalog_price:${t.kind}`)
  const price: PriceBook = { version: 'opencode-catalog', inputUsdPerMillion: inputPrice, outputUsdPerMillion: outputPrice }
  return (['A', 'B'] as const).map(condition => {
    const input = inputs[condition]
    return { kind: t.kind, condition, price, cents: usdToReservedCents(estimateRequestCostUsd(input.images, input.ocrText, input.prompt, maxOutputTokens, price)), bodySha256: sha256Hex(t.adapter.buildRequestBody(input)), promptSha256: sha256Hex(input.prompt) }
  })
})
const totalCents = estimates.reduce((sum, e) => sum + e.cents * rounds, 0)
const requestCaps = { qwen: 3, moonshot: Math.min(budget.maxRequestCents, budget.providerLimitCents.moonshot) }
const exceeds = totalCents > budget.globalLimitCents || estimates.some(e => e.cents <= 0 || e.cents > requestCaps[e.kind]) || kinds.some(k => estimates.filter(e => e.kind === k).reduce((sum, e) => sum + e.cents * rounds, 0) > budget.providerLimitCents[k] || requestCaps[k] > budget.maxRequestCents || requestCaps[k] > budget.providerLimitCents[k])
const plan = { manifestSha256: dataset.inputManifestSha256, labelsSha256: dataset.inputFilesSha256['labels.json'], promptVersions: { A: `${dataset.promptVersion}+json-array-v1`, B: QA10_PROMPT_VERSION }, maxOutputTokens, timeoutMs, rounds, plannedRequests: 4, estimates, totalCents, budget, requestCaps, exceeds }
if (!live) { console.log(JSON.stringify({ mode: 'dry-run', ...plan }, null, 2)); process.exit(exceeds ? 3 : 0) }
if (exceeds) throw new Error('cost_estimate_exceeds_budget')
const originalOut = resolve(root, '.data/ocr-qa-10-comparison.json')
const out = resume ? resolve(root, '.data/ocr-qa-10-resumed.json') : originalOut
if (existsSync(out)) throw new Error('existing_report_not_overwritten')
const pool = new Pool({ connectionString: dbUrl, max: 2 })
type Trial = { providerKind: ProviderKind; condition: 'A' | 'B'; trial: number; httpOk: boolean; ok: boolean; jsonContractPassed: boolean; costUsd: number | null; chargedCents: number; durationMs: number | null; metrics: ReturnType<typeof computeQa09TrialMetrics> | null; decisions?: QaDecision[]; [key: string]: unknown }
const trials: Trial[] = []
if (resume) {
  const previous = JSON.parse(readFileSync(originalOut, 'utf8'))
  const expected = ['qwen:A:1', 'moonshot:B:1', 'moonshot:A:1']
  if (previous.complete || previous.abortReason !== 'reservation_denied:budget_denied' || previous.inFlight !== null || previous.plan.manifestSha256 !== plan.manifestSha256 || previous.trials?.length !== expected.length || previous.trials.some((t: Trial, i: number) => `${t.providerKind}:${t.condition}:${t.trial}` !== expected[i] || !t.httpOk || !t.ok || t.billingSource !== 'balance' || t.requestBodySha256 !== estimates.find(n => n.kind === t.providerKind && n.condition === t.condition)?.bodySha256) || previous.plan.estimates.length !== 4 || new Set(previous.plan.estimates.map((e: { kind: string; condition: string }) => `${e.kind}:${e.condition}`)).size !== 4 || previous.plan.estimates.some((e: { kind: string; condition: string; bodySha256: string }) => estimates.find(n => n.kind === e.kind && n.condition === e.condition)?.bodySha256 !== e.bodySha256)) throw new Error('unsafe_resume_report')
  const ledgerRows = await pool.query("select label, used_cents, reserved_cents from siso.budgets where label like 'qa10:%'")
  const values = new Map(ledgerRows.rows.map(r => [r.label, r]))
  const expectedLedger = new Map([['qa10:budget:global', 16], ['qa10:budget:global:count', 3], ['qa10:budget:provider:moonshot', 15], ['qa10:budget:provider:qwen', 1]])
  if (ledgerRows.rows.length !== expectedLedger.size || [...expectedLedger].some(([label, used]) => values.get(label)?.used_cents !== used || values.get(label)?.reserved_cents !== 0)) throw new Error('unsafe_resume_ledger')
  trials.push(...previous.trials)
}
writeFileSync(out, JSON.stringify({ kind: 'ocr-qa-10', complete: false, abortReason: 'not_started', plan, trials }, null, 2), { encoding: 'utf8', flag: 'wx' })
let abortReason: string | null = null
let inFlight: { providerKind: ProviderKind; condition: 'A' | 'B'; trial: number; reservedCents: number } | null = null
const save = () => {
  const summaries = targets.flatMap(t => (['A', 'B'] as const).map(condition => {
    const rows = trials.filter(r => r.providerKind === t.kind && r.condition === condition)
    return { providerKind: t.kind, condition, ...summarizeQa09ModelTrials(rows, dataset) }
  }))
  writeFileSync(out, JSON.stringify({ kind: 'ocr-qa-10', complete: !abortReason && inFlight === null && trials.length === 4, abortReason, inFlight, plan, trials, summaries, realSourceTransfers: 0, note: 'QA-09集計のIVSを含む値は参考値。主集計は非IVSのみ別途算出する。' }, null, 2), { encoding: 'utf8', flag: 'w' })
}
try {
  for (let round = 1; round <= rounds && !abortReason; round++) {
    const schedule = round % 2 ? [['qwen', 'A'], ['moonshot', 'B'], ['moonshot', 'A'], ['qwen', 'B']] as const : [['qwen', 'B'], ['moonshot', 'A'], ['moonshot', 'B'], ['qwen', 'A']] as const
    for (const [kind, condition] of schedule) {
      if (trials.some(r => r.providerKind === kind && r.condition === condition && r.trial === round)) continue
      const target = targets.find(t => t.kind === kind)!
      const estimate = estimates.find(e => e.kind === kind && e.condition === condition)!
      const requestCap = requestCaps[kind]
      const ledger = createBudgetLedger({ kind, config: { globalLimitCents: budget.globalLimitCents, providerLimitCents: budget.providerLimitCents[kind], maxRequestCents: requestCap, maxRequests: budget.maxRequests }, globalLabel: 'qa10:budget:global', providerLabel: `qa10:budget:provider:${kind}` })
      console.error(`[progress] ${round}/${rounds} ${kind} ${condition}`)
      const transaction = async <T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> => {
        const client = await pool.connect()
        try { await client.query('begin'); const value = await fn(client); await client.query('commit'); return value }
        catch (error) { await client.query('rollback').catch(() => {}); throw error }
        finally { client.release() }
      }
      const reservation = await transaction(client => ledger.reserveInTx(client, requestCap))
      if (!reservation.ok) { abortReason = `reservation_denied:${reservation.code}`; save(); break }
      inFlight = { providerKind: kind, condition, trial: round, reservedCents: requestCap }
      save()
      const result = await (async () => {
        try {
        const res = await target.adapter.invoke({ ...inputs[condition], expectedBodySha256: estimate.bodySha256 })
        if (!res.ok) {
          const chargedCents = res.ambiguous ? requestCap : 0
          const record: Trial = { providerKind: kind, condition, trial: round, httpOk: false, ok: false, jsonContractPassed: false, durationMs: res.durationMs, costUsd: null, metrics: null, errorClass: res.errorClass, ambiguous: res.ambiguous, chargedCents }
          return { chargedCents, value: record }
        }
        const chargedCents = usdToReservedCents(res.costUsd)
        const parsed = parseQaResponseWithZod(res.body, dataset.regionIds)
        const allowed = res.billingSource === 'balance' && chargedCents <= requestCap
        const record: Trial = { providerKind: kind, condition, trial: round, httpOk: true, ok: allowed && parsed.ok, jsonContractPassed: parsed.ok, durationMs: res.durationMs, costUsd: res.costUsd, metrics: allowed && parsed.ok ? computeQa09TrialMetrics(parsed.decisions, dataset.labels) : null, qa10Metrics: allowed && parsed.ok ? computeQa10Metrics(parsed.decisions, dataset.labels) : null, ...(parsed.ok ? { decisions: parsed.decisions } : { zodIssues: parsed.issues }), usage: res.usage, costSource: res.costSource, billingSource: res.billingSource, chargedCents, requestId: res.requestId, requestBodySha256: res.requestBodySha256, responseSha256: sha256Hex(res.body), responseBody: res.body }
        return { chargedCents, value: record }
        } catch {
          const chargedCents = requestCap
          const record: Trial = { providerKind: kind, condition, trial: round, httpOk: false, ok: false, jsonContractPassed: false, durationMs: null, costUsd: null, metrics: null, errorClass: 'unexpected_failure', ambiguous: true, chargedCents }
          return { chargedCents, value: record }
        }
      })()
      trials.push(result.value)
      save()
      try { await transaction(client => ledger.settleInTx(client, { reservedCents: requestCap, chargedCents: result.chargedCents })) }
      catch { abortReason = 'settlement_unknown_manual_reconciliation'; save(); break }
      inFlight = null
      if (!result.value.httpOk || result.value.billingSource !== 'balance' || result.chargedCents > requestCap) abortReason = 'transport_or_policy_failure'
      save()
      if (abortReason) break
    }
  }
} finally { await pool.end() }
console.log(JSON.stringify({ out, complete: !abortReason && trials.length === 4, abortReason, count: trials.length }))
