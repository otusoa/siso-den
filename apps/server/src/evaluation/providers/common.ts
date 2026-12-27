import type { PriceBook, ProviderErrorClass, ProviderImage, ProviderKind, TokenUsage } from './types.ts'

export function makeFailure(args: {
  provider: ProviderKind
  modelId: string
  errorClass: ProviderErrorClass
  message: string
  durationMs: number
  httpStatus?: number | null
  ambiguous?: boolean
  requestId?: string | null
  requestBodySha256?: string
  body?: string
}) {
  return {
    ok: false as const,
    provider: args.provider,
    modelId: args.modelId,
    errorClass: args.errorClass,
    message: args.message.slice(0, 1000),
    httpStatus: args.httpStatus ?? null,
    // タイムアウト・切断・5xx・Usage/料金不明は費用発生の可能性があるため unknown（保守計上）扱いにする
    ambiguous: args.ambiguous ?? false,
    retryable: false as const,
    durationMs: args.durationMs,
    requestId: args.requestId ?? null,
    ...(args.requestBodySha256 ? { requestBodySha256: args.requestBodySha256 } : {}),
    ...(args.body !== undefined ? { body: args.body } : {}),
  }
}

export function finiteNonNegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

// モデルがMarkdownのコードフェンスでJSONを囲んだ場合のみ外枠を外す。中身の構文検証は既存Zod検証器へ委ねる
export function stripJsonCodeFence(text: string): string {
  const trimmed = text.trim()
  const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed)
  return match ? match[1] : text
}

// 実請求額が返っている場合はそれを採用し、なければ版付き料金マスターから算出する。両方不明なら null（0円と混同しない）
export function resolveCostUsd(usage: TokenUsage, reportedCostUsd: number | null, price?: PriceBook):
  { costUsd: number; priceBookCostUsd: number | null; costSource: 'provider_reported' | 'price_book'; pricingVersion: string } | null {
  const priceBookCostUsd = price
    ? (usage.inputTokens * price.inputUsdPerMillion + usage.outputTokens * price.outputUsdPerMillion) / 1_000_000
    : null
  if (reportedCostUsd !== null && reportedCostUsd !== undefined) {
    if (!Number.isFinite(reportedCostUsd) || reportedCostUsd < 0) return null
    return { costUsd: reportedCostUsd, priceBookCostUsd, costSource: 'provider_reported', pricingVersion: price?.version ?? 'provider-reported-v1' }
  }
  if (!price || priceBookCostUsd === null || !Number.isFinite(priceBookCostUsd) || priceBookCostUsd < 0) return null
  return { costUsd: priceBookCostUsd, priceBookCostUsd, costSource: 'price_book', pricingVersion: price.version }
}

export function usdToReservedCents(usd: number): number {
  // 予算を過少計上しないよう切り上げ。課金が発生するわずかな額を0セントにしない（無料0のみ0セント）
  if (usd <= 0) return 0
  return Math.max(1, Math.ceil(usd * 100 - 1e-9))
}

// PNGのIHDRから幅・高さを取得して画像トークンを保守的に見積もる。不明な形式はバイト長から保守的に推定する
function estimateImageTokens(image: ProviderImage): number {
  try {
    const buf = Buffer.from(image.base64, 'base64')
    if (buf.length >= 24 && buf.toString('ascii', 1, 4) === 'PNG') {
      const width = buf.readUInt32BE(16)
      const height = buf.readUInt32BE(20)
      if (width > 0 && height > 0 && width <= 50_000 && height <= 50_000) {
        return Math.ceil((width * height) / 400) + 256
      }
    }
  } catch { /* フォールバックへ */ }
  return Math.ceil(image.base64.length / 32) + 256
}

export function estimateRequestCostUsd(
  images: ProviderImage[], ocrText: string, prompt: string, maxOutputTokens: number, price: PriceBook,
): number {
  const textTokens = Math.ceil((ocrText.length + prompt.length) * 1.5)
  const imageTokens = images.reduce((sum, img) => sum + estimateImageTokens(img), 0)
  // 見積誤差による予約超過を抑えるため1.5倍の安全係数を掛ける
  const conservativeInputTokens = Math.ceil((textTokens + imageTokens) * 1.5)
  return (conservativeInputTokens * price.inputUsdPerMillion + maxOutputTokens * price.outputUsdPerMillion) / 1_000_000
}
