import type { ProviderAdapter, ProviderCallInput, ProviderCallResult, ProviderKind } from './types.ts'
import type { ProviderSettings } from './config.ts'
import { resolveApiKey } from './config.ts'
import { extractRequestId, guardedPostJson, joinEndpoint, redactSecret, validateBaseUrl, type FetchLike } from './guarded-http.ts'
import { finiteNonNegative, makeFailure, resolveCostUsd, stripJsonCodeFence } from './common.ts'

type Deps = { fetchImpl?: FetchLike }

// 方式A+B: OpenAI Chat Completions 互換の共通Providerアダプター。
// Moonshot・Qwen・Gemini を modelId の切り替えで扱い、OpenCode従量課金ゲートウェイ（/inference/openai/v1）と
// OpenAI互換の直接API（Moonshot / DashScope）の双方に対応する。モデルIDのハードコードはしない。
export function createOpenAICompatibleAdapter(
  kind: ProviderKind,
  settings: ProviderSettings,
  deps: Deps = {},
): ProviderAdapter {
  const modelId = settings.modelId ?? ''
  const id = `${kind}@${modelId || 'unset'}`

  const buildRequestBody = (input: ProviderCallInput) => {
    const body: Record<string, unknown> = {
      model: settings.modelId,
      max_tokens: settings.maxOutputTokens,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: `${input.prompt}\n\nOCR文字列:\n${input.ocrText}` },
          ...input.images.map(image => ({
            type: 'image_url',
            image_url: { url: `data:${image.mimeType};base64,${image.base64}` },
          })),
        ],
      }],
    }
    // temperature 非対応モデル（例: kimi-k3.1-pro）があるため、明示設定がある場合のみ送る
    if (settings.temperature !== undefined) body.temperature = settings.temperature
    if (settings.jsonObjectMode) body.response_format = { type: 'json_object' }
    return JSON.stringify(body)
  }

  return {
    kind,
    modelId,
    id,
    buildRequestBody,
    async invoke(input: ProviderCallInput): Promise<ProviderCallResult> {
      const startedAt = Date.now()
      const modelLabel = settings.modelId || 'unset'
      const invalid = (message: string) => makeFailure({
        provider: kind, modelId: modelLabel, errorClass: 'invalid_config', message, durationMs: Date.now() - startedAt,
      })

      if (!settings.modelId) return invalid('model_id_missing')
      const baseCheck = validateBaseUrl(settings.baseUrl)
      if (!baseCheck.ok) return invalid(baseCheck.reason)
      const apiKey = settings.apiKey || resolveApiKey(settings)
      if (!apiKey) return invalid('api_key_missing')

      const bodyString = buildRequestBody(input)
      const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` }
      if (kind === 'qwen' && settings.workspaceId) headers['X-DashScope-WorkSpace'] = settings.workspaceId

      const http = await guardedPostJson({
        url: joinEndpoint(settings.baseUrl, '/chat/completions'),
        headers,
        bodyString,
        apiKey,
        timeoutMs: input.timeoutMs ?? settings.timeoutMs,
        signal: input.signal,
        expectedBodySha256: input.expectedBodySha256,
        fetchImpl: deps.fetchImpl,
      })
      const durationMs = Date.now() - startedAt
      if (!http.ok) {
        return makeFailure({
          provider: kind, modelId: modelLabel, errorClass: http.errorClass, message: http.message,
          httpStatus: http.httpStatus, ambiguous: http.ambiguous, durationMs, requestId: http.requestId,
          requestBodySha256: http.requestBodySha256,
        })
      }

      let json: Record<string, any>
      try {
        const parsed = JSON.parse(http.text)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not_object')
        json = parsed
      } catch {
        return makeFailure({
          provider: kind, modelId: modelLabel, errorClass: 'server_error', message: 'response_envelope_not_json',
          httpStatus: 200, ambiguous: true, durationMs, requestId: extractRequestId(http.headers, null),
          requestBodySha256: http.requestBodySha256,
        })
      }
      const requestId = extractRequestId(http.headers, json)
      const content = json.choices?.[0]?.message?.content
      const rawText = typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content.map((part: { text?: unknown }) => typeof part?.text === 'string' ? part.text : '').join('')
          : ''
      const body = stripJsonCodeFence(rawText)
      const usageJson = json.usage
      const inputTokens = finiteNonNegative(usageJson?.prompt_tokens)
      const outputTokens = finiteNonNegative(usageJson?.completion_tokens)

      if (!body.trim() || inputTokens === null || outputTokens === null) {
        // HTTP 200でも本文またはUsageが欠落する場合は正常評価にせず、課金の可能性があるため ambiguous にする
        const missingUsage = inputTokens === null || outputTokens === null
        return makeFailure({
          provider: kind, modelId: modelLabel,
          errorClass: missingUsage ? 'usage_missing' : 'empty_response',
          message: missingUsage ? 'usage_missing' : 'empty_model_content',
          httpStatus: 200, ambiguous: true, durationMs, requestId, requestBodySha256: http.requestBodySha256,
          body: redactSecret(body, apiKey),
        })
      }
      const totalTokens = finiteNonNegative(usageJson.total_tokens) ?? inputTokens + outputTokens
      const cachedTokens = finiteNonNegative(usageJson?.prompt_tokens_details?.cached_tokens)
      const reasoningTokens = finiteNonNegative(usageJson?.completion_tokens_details?.reasoning_tokens)
      const usage = {
        inputTokens, outputTokens, totalTokens,
        ...(cachedTokens !== null ? { cachedTokens } : {}),
        ...(reasoningTokens !== null ? { reasoningTokens } : {}),
      }
      // OpenCode従量課金では usage.cost（実請求額・list_cost）が返る
      const reportedCostUsd = finiteNonNegative(usageJson.cost) ?? finiteNonNegative(usageJson?.opencode?.list_cost)
      const resolved = resolveCostUsd(usage, reportedCostUsd, settings.price)
      if (!resolved) {
        return makeFailure({
          provider: kind, modelId: modelLabel, errorClass: 'usage_missing', message: 'cost_unavailable_without_price_book',
          httpStatus: 200, ambiguous: true, durationMs, requestId, requestBodySha256: http.requestBodySha256, body,
        })
      }
      return {
        ok: true, provider: kind, modelId: settings.modelId, body,
        usage, reportedCostUsd, ...resolved,
        billingSource: typeof usageJson?.opencode?.billing_source === 'string' ? usageJson.opencode.billing_source : null,
        durationMs, requestId, requestBodySha256: http.requestBodySha256,
      }
    },
  }
}
