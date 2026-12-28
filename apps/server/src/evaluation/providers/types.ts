import type { PoolClient } from 'pg'

// OCR-QA-08: Provider共通の入出力・エラー分類型。Provider固有のAPI形式はこの層の外へ出さない。
export type ProviderKind = 'moonshot' | 'qwen' | 'gemini'

export const PROVIDER_KINDS: ProviderKind[] = ['moonshot', 'qwen', 'gemini']

export type ProviderErrorClass =
  | 'auth_failed'
  | 'forbidden'
  | 'model_not_found'
  | 'invalid_image'
  | 'invalid_request'
  | 'rate_limited'
  | 'timeout'
  | 'aborted'
  | 'server_error'
  | 'network_error'
  | 'usage_missing'
  | 'empty_response'
  | 'invalid_config'
  | 'budget_denied'
  | 'request_cap_exceeded'
  | 'run_count_exceeded'

export type ProviderImage = {
  base64: string
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
}

export type ProviderCallInput = {
  images: ProviderImage[]
  // 画像に対応するOCR文字列（単一行または領域JSON文字列）。画像と同じリクエストで送る。
  ocrText: string
  prompt: string
  timeoutMs?: number
  signal?: AbortSignal
  // AI-H Guarded Fetch: 送信直前に実リクエストボディのSHA-256が事前承認値と一致する場合のみ送信する
  expectedBodySha256?: string
}

export type TokenUsage = {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  cachedTokens?: number
  reasoningTokens?: number
}

export type PriceBook = {
  version: string
  // 1MトークンあたりのUSD
  inputUsdPerMillion: number
  outputUsdPerMillion: number
}

export type ProviderCallSuccess<K extends string = ProviderKind> = {
  ok: true
  provider: K
  modelId: string
  body: string
  usage: TokenUsage
  // Providerが返した実請求額（USD）。OpenCode従量課金では usage.cost / list_cost が返る
  reportedCostUsd: number | null
  // 実請求額優先・なければ料金マスターから計算した確定費用（USD）
  costUsd: number
  priceBookCostUsd?: number | null
  costSource: 'provider_reported' | 'price_book'
  billingSource: string | null
  pricingVersion: string
  durationMs: number
  requestId: string | null
  requestBodySha256: string
}

export type ProviderCallFailure<K extends string = ProviderKind> = {
  ok: false
  provider: K
  modelId: string
  errorClass: ProviderErrorClass
  message: string
  httpStatus: number | null
  // 送信が相手側へ届いた可能性がある（タイムアウト・切断・5xx・Usage不明等）＝費用不明として予約を消費扱いにする判定に使う
  ambiguous: boolean
  retryable: false
  durationMs: number
  requestId: string | null
  requestBodySha256?: string
  // モデルの生テキスト（HTTP 200だが内容が不正な場合等）。キーは含まれない
  body?: string
}

export type ProviderCallResult<K extends string = ProviderKind> = ProviderCallSuccess<K> | ProviderCallFailure<K>

export interface ProviderAdapter<Input = ProviderCallInput, K extends string = ProviderKind> {
  readonly kind: K
  readonly modelId: string
  // attempts.provider に記録する識別子（モデルIDも明示し来歴を分離する）
  readonly id: string
  // リクエストボディ生成（ハッシュ事前計算・比較Manifestのペイロードハッシュ記録にも使用）
  buildRequestBody(input: Input): string
  invoke(input: Input): Promise<ProviderCallResult<K>>
}

export type BudgetScopeConfig = {
  // 全体・Provider別の予算上限（セント整数）。0 は「有料実行不可（Fail-Closed）」を意味する
  globalLimitCents: number
  providerLimitCents: number
  // 1リクエストの見積上限（セント）
  maxRequestCents: number
  // 実行回数上限（send_pending に到達した試行の累積数で数える）
  maxRequests: number
}

export type BudgetGuardRejection = 'budget_denied' | 'request_cap_exceeded' | 'run_count_exceeded'

export type BudgetHooks = {
  providerKey: string
  config: BudgetScopeConfig
  // 既存の Tx（PoolClient）上でアドバイザリロックを取り、予算ガードと予約を原子的に行う
  reserveInTx: (tx: PoolClient, estimateCents: number) => Promise<{ ok: true } | { ok: false; code: BudgetGuardRejection }>
  // 予約済み金額の精算。chargedCents は used_cents へ加算する確定金額（判明費用または結果不明時の保守計上額）
  settleInTx: (tx: PoolClient, args: { reservedCents: number; chargedCents: number }) => Promise<void>
}
