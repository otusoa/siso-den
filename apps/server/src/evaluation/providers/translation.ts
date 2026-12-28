import { z } from 'zod'
import { canonicalize, sha256Hex } from '../../c2/canon.ts'
import { makeFailure, resolveCostUsd, stripJsonCodeFence } from './common.ts'
import type { ProviderAdapter, TokenUsage } from './types.ts'

export const translationMockModel = 'local-translation-mock-v1'
export const translationSettings = { outputFormat: 'translation-json-v1', language: 'ja', timeoutMs: 5000 } as const
const mockPrice = { version: 'local-mock-v1', inputUsdPerMillion: 0, outputUsdPerMillion: 0 }
export const translationProviderRequest = z.strictObject({
  purpose: z.literal('translation'),
  sourceId: z.number().int().positive(),
  artifactId: z.uuid(),
  version: z.number().int().positive(),
  mode: z.enum(['adopted', 'draft']),
  paragraph: z.number().int().nonnegative(),
  inputHash: z.string().regex(/^[a-f0-9]{64}$/),
  target: z.string().min(1).max(8000),
  before: z.string().max(8000).nullable(),
  after: z.string().max(8000).nullable(),
  instruction: z.string().min(1).max(8000),
  promptVersion: z.string().min(1),
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  settings: z.strictObject({
    outputFormat: z.literal(translationSettings.outputFormat),
    language: z.literal(translationSettings.language),
    timeoutMs: z.number().int().min(1).max(30000),
  }),
})
type TranslationRequest = z.infer<typeof translationProviderRequest>

const outputSchema = z.strictObject({
  translation: z.string().min(1).max(8000),
  notes: z.array(z.string().max(8000)).max(20),
  uncertainties: z.array(z.string().max(8000)).max(20),
  interpretationCautions: z.array(z.string().max(8000)).max(20),
})
const tokens = z.number().int().min(0).max(2147483647)
const usageSchema = z.strictObject({ inputTokens: tokens, outputTokens: tokens, totalTokens: tokens })
  .refine(usage => usage.totalTokens === usage.inputTokens + usage.outputTokens)
type MockReply = {
  body: string
  usage: TokenUsage | null
}
export type TranslationMock = (input: TranslationRequest, signal: AbortSignal) =>
  z.infer<typeof outputSchema> | MockReply | null | Promise<z.infer<typeof outputSchema> | MockReply | null>

const fixtures = new Map([
  ['朝まだき、里人は川のほとりに集ひたり。', '明け方、村の人たちは川辺に集まっていた。'],
  ['翁は、雨降らば道を改むべしと言へり。', '老人は、雨が降ったら別の道を通るべきだと言った。'],
  ['そののち、皆おのおのの家へ帰りぬ。', 'その後、皆はそれぞれの家に帰った。'],
])

function defaultMock(input: TranslationRequest) {
  const translation = fixtures.get(input.target)
  return translation ? { translation, notes: [], uncertainties: [], interpretationCautions: [] } : null
}

type LocalInput = { request: TranslationRequest; expectedBodySha256?: string; signal?: AbortSignal }
type LocalAdapter = ProviderAdapter<LocalInput, 'local_mock'>

export function selectTranslationProvider(modelId = translationMockModel, mock: TranslationMock = defaultMock) {
  if (process.env.SISO_TRANSLATION_MOCK_ENABLED !== 'true' || modelId !== translationMockModel
    || (process.env.SISO_TRANSLATION_PROVIDER ?? 'local_mock') !== 'local_mock') return null
  const adapter: LocalAdapter = {
    kind: 'local_mock',
    id: translationMockModel,
    modelId,
    buildRequestBody({ request }) { return canonicalize(translationProviderRequest.parse(request)) },
    async invoke(input) {
      const start = Date.now()
      const base = { provider: 'local_mock' as const, modelId, requestId: null }
      const fail = (errorClass: Parameters<typeof makeFailure>[0]['errorClass'], ambiguous = false) =>
        makeFailure({ ...base, errorClass, message: errorClass, durationMs: Date.now() - start, ambiguous })
      const { request, signal } = input
      const parsed = translationProviderRequest.safeParse(request)
      if (!parsed.success || request.providerId !== adapter.id || request.modelId !== modelId) return fail('invalid_request')
      const requestBodySha256 = sha256Hex(adapter.buildRequestBody(input))
      if (requestBodySha256 !== input.expectedBodySha256) return fail('invalid_request')
      if (signal?.aborted) return fail('aborted')
      const controller = new AbortController()
      let stop!: (reason: 'timeout' | 'aborted') => void
      const interrupted = new Promise<'timeout' | 'aborted'>(resolve => { stop = resolve })
      const abort = () => stop('aborted')
      signal?.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(() => stop('timeout'), request.settings.timeoutMs)
      try {
        // 同期のモックは純粋計算。Promiseの応答喪失は保守的に結果不明として扱う。
        const response = Promise.resolve(mock(parsed.data, controller.signal)).catch(() => 'network_error' as const)
        const reply = await Promise.race([response, interrupted])
        if (reply === 'timeout' || reply === 'aborted') {
          controller.abort()
          return fail(reply, true)
        }
        if (reply === 'network_error') return fail(reply, true)
        if (!reply) return fail('empty_response')
        const envelope = 'body' in reply ? reply : {
          body: JSON.stringify(reply), usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        }
        const usage = usageSchema.safeParse(envelope.usage)
        if (!usage.success) return fail('usage_missing', true)
        const cost = resolveCostUsd(usage.data, null, mockPrice)
        if (!cost) return fail('usage_missing', true)
        return {
          ...base, ok: true, body: envelope.body, usage: usage.data,
          reportedCostUsd: null, ...cost, billingSource: null,
          durationMs: Date.now() - start, requestBodySha256,
        }
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
    },
  }
  return adapter
}

export function readTranslationOutput(body: string) {
  try {
    return outputSchema.safeParse(JSON.parse(stripJsonCodeFence(body))).data ?? null
  } catch { return null }
}
