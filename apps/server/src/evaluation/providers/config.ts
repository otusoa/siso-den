import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { PriceBook, ProviderKind } from './types.ts'
import { validateBaseUrl } from './guarded-http.ts'

type EnvMap = Record<string, string | undefined>

// OpenCode従量課金（balance払い）の公式ゲートウェイURL。直接契約の公式エンドポイントとは別に明示指定で切り替える
// A+B方式: OpenCodeゲートウェイ内では3モデルとも OpenAI Chat Completions 互換経路に統一する（実測200確認済み）
export const OPENCODE_ENDPOINTS: Record<ProviderKind, string> = {
  moonshot: 'https://opencode.ai/inference/openai/v1',
  qwen: 'https://opencode.ai/inference/openai/v1',
  gemini: 'https://opencode.ai/inference/openai/v1',
}

export const DIRECT_ENDPOINTS: Record<ProviderKind, string> = {
  moonshot: 'https://api.moonshot.ai/v1',
  qwen: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  // Google公式のOpenAI互換エンドポイント（共通アダプターが /chat/completions を連結する）
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
}

const ENV_PREFIX: Record<ProviderKind, string> = {
  moonshot: 'MOONSHOT',
  qwen: 'DASHSCOPE',
  gemini: 'GEMINI',
}

export type ProviderSettings = {
  kind: ProviderKind
  apiKey?: string
  modelId?: string
  baseUrl: string
  workspaceId?: string
  timeoutMs: number
  maxOutputTokens: number
  // モデルカタログで temperature: false のモデルがあるため、既定では temperature を送らない（明示指定時のみ送る）
  temperature?: number
  // 既定 false: json_object モードはモデルがトップレベルをオブジェクト化する傾向があるため、配列契約では付けない
  jsonObjectMode?: boolean
  price?: PriceBook
  useOpenCode: boolean
  // APIキーが個別に未設定のとき、OpenCode Consoleのローカルログイン資格情報をサーバー側でのみ参照するか
  useOpenCodeTokenHelper: boolean
  openCodeHelperPath: string
}

function parsePositiveNumber(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : Number.NaN
}

function parseNonNegativeNumber(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

export function loadProviderSettings(kind: ProviderKind, env: EnvMap = process.env): ProviderSettings {
  const prefix = ENV_PREFIX[kind]
  const useOpenCode = env.SISO_EVALUATION_USE_OPENCODE === 'true'
  const baseUrl = env[`${prefix}_BASE_URL`] || (useOpenCode ? OPENCODE_ENDPOINTS[kind] : DIRECT_ENDPOINTS[kind])
  const inputPrice = parseNonNegativeNumber(env[`${prefix}_PRICE_INPUT_USD`])
  const outputPrice = parseNonNegativeNumber(env[`${prefix}_PRICE_OUTPUT_USD`])
  const price: PriceBook | undefined = inputPrice !== undefined && outputPrice !== undefined
    ? { version: env.SISO_QA08_PRICING_VERSION || 'manual-env-v1', inputUsdPerMillion: inputPrice, outputUsdPerMillion: outputPrice }
    : undefined
  const timeoutMs = parsePositiveNumber(env.SISO_QA08_TIMEOUT_MS, 60_000)
  const maxOutputTokens = parsePositiveNumber(env[`${prefix}_MAX_OUTPUT_TOKENS`], 4096)
  const temperature = env[`${prefix}_TEMPERATURE`] === undefined || env[`${prefix}_TEMPERATURE`] === ''
    ? undefined : Number(env[`${prefix}_TEMPERATURE`])

  const defaultConsoleExe = process.env.USERPROFILE
    ? join(process.env.USERPROFILE, '.local', 'share', 'opencode-console', 'cli', 'opencode-console.exe')
    : 'opencode-console'

  return {
    kind,
    apiKey: env[`${prefix}_API_KEY`] || (useOpenCode ? env.OPENCODE_API_KEY : undefined) || undefined,
    modelId: env[`${prefix}_MODEL`] || undefined,
    baseUrl,
    workspaceId: kind === 'qwen' ? env.DASHSCOPE_WORKSPACE_ID || undefined : undefined,
    timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 60_000,
    maxOutputTokens: Number.isFinite(maxOutputTokens) ? Math.floor(maxOutputTokens) : 4096,
    temperature: temperature !== undefined && Number.isFinite(temperature) ? temperature : undefined,
    jsonObjectMode: env.SISO_QA08_JSON_OBJECT_MODE === 'true',
    price,
    useOpenCode,
    useOpenCodeTokenHelper: useOpenCode && (env.SISO_EVALUATION_OPENCODE_TOKEN_HELPER === 'true' || (!env[`${prefix}_API_KEY`] && !env.OPENCODE_API_KEY && existsSync(defaultConsoleExe))),
    openCodeHelperPath: env.SISO_OPENCODE_HELPER_PATH || defaultConsoleExe,
  }
}

// サーバー側プロセス内でのみAPIキーを解決する。取得失敗時は値を出力せず false を返す
export function resolveApiKey(settings: ProviderSettings): string | null {
  if (settings.apiKey) return settings.apiKey
  if (!settings.useOpenCodeTokenHelper) return null
  try {
    const token = execFileSync(settings.openCodeHelperPath, ['token'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000,
    }).trim()
    return token || null
  } catch {
    return null
  }
}

export type BudgetEnvConfig = {
  globalLimitCents: number
  providerLimitCents: Record<ProviderKind, number>
  maxRequestCents: number
  maxRequests: number
}

function usdEnvToCents(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.round(n * 100)
}

// 予算環境変数が未指定なら上限0（Fail-Closed＝有料送信不可）。4.20 USD を暗黙の利用可能予算にしない
export function loadBudgetEnvConfig(env: EnvMap = process.env): BudgetEnvConfig {
  const maxRequestsRaw = env.SISO_QA08_MAX_REQUESTS === undefined || env.SISO_QA08_MAX_REQUESTS === ''
    ? 20 : Number(env.SISO_QA08_MAX_REQUESTS)
  return {
    globalLimitCents: usdEnvToCents(env.SISO_QA08_TOTAL_BUDGET_USD, 0),
    providerLimitCents: {
      moonshot: usdEnvToCents(env.MOONSHOT_BUDGET_USD, 0),
      qwen: usdEnvToCents(env.DASHSCOPE_BUDGET_USD, 0),
      gemini: usdEnvToCents(env.GEMINI_BUDGET_USD, 0),
    },
    maxRequestCents: usdEnvToCents(env.SISO_QA08_MAX_REQUEST_USD, 100),
    maxRequests: Number.isSafeInteger(maxRequestsRaw) && maxRequestsRaw >= 0 ? maxRequestsRaw : 0,
  }
}

export function assertValidBaseUrl(baseUrl: string): void {
  const checked = validateBaseUrl(baseUrl)
  if (!checked.ok) throw new Error(checked.reason)
}

// ログ・レポートにBase URLを出す際、設定ミスで混入した認証情報・クエリを落とす
export function safeBaseUrlForLog(baseUrl: string): string {
  try {
    const u = new URL(baseUrl)
    return `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, '') || `${u.protocol}//${u.host}/`
  } catch {
    return '<invalid_base_url>'
  }
}
