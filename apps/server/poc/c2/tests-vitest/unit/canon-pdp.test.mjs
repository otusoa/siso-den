import { describe, it, expect, vi } from 'vitest'
import { canonicalize, canonicalDigest, sha256Utf8, CANON_VERSION } from '../../src/canon.mjs'
import { buildH4OcrEvalDto, h4OcrEvalDtoSchema, localInspectH5, evaluatePdp, POLICY_VERSION } from '../../src/pdp.mjs'
import { TINY_PNG_BASE64 } from '../../src/fixtures.mjs'

// C2-PoC-10：純粋関数・canonicalization・PDP・H4 DTOはVitestネイティブAPIで記述
const dto = () => buildH4OcrEvalDto({
  approvedPromptVersion: 'ocr-eval-prompt-v1',
  regions: [{ id: 'r1', page: 1, rect: [0, 0, 10, 10], text: '潮の香り', imageBase64: TINY_PNG_BASE64 }],
  budgetId: 'secret-internal-budget',
  evidenceUri: 'https://evidence.invalid/secret-letter',
})

const baseContext = () => ({
  policyVersion: POLICY_VERSION,
  authz: { canView: true, canRequestExternalAi: true },
  purpose: 'ocr_evaluate',
  rights: { effect: 'permit', hasConflict: false, hasMissingEvidence: false, hasExpired: false, graphInvalid: false },
  provider: { profileVerified: true, endpointOrigin: 'https://gw.example.invalid', modelId: 'm1', reviewDueAtMs: 9e12, retentionPolicy: 'zero-retention', trainingPolicy: 'not-used', zdrEnabled: true, zdrRequired: false, processingRegions: ['jp'], allowedPurposes: ['ocr_evaluate'], gateway: { id: 'g', verified: true }, finalProvider: { id: 'f', verified: true } },
  dataClassification: { visibility: 'restricted', confidentiality: 'normal', externalTransfer: 'allowed', personalData: 'absent' },
  requestedEndpointOrigin: 'https://gw.example.invalid', requestedModel: 'm1', h5Outcome: 'pass', estimatedCostCents: 5, priceRevision: 'p1', budgetAvailable: true, payloadDigest: 'h', expectedPayloadDigest: 'h', evaluatedAtMs: 1_000_000, previewExpired: false,
})

describe('siso-canon-v1 (Vitest Unit)', () => {
  it('キー順差を吸収し、配列順差は別digestにする', () => {
    expect(canonicalize({ b: 2, a: { d: 4, c: 3 } })).toBe('{"a":{"c":3,"d":4},"b":2}')
    expect(canonicalDigest({ b: 2, a: 1 })).toBe(canonicalDigest({ a: 1, b: 2 }))
    expect(canonicalDigest({ a: [1, 2] })).not.toBe(canonicalDigest({ a: [2, 1] }))
  })

  it.each([
    ['undefined', undefined], ['NaN', NaN], ['Infinity', Infinity], ['float', 0.1], ['bigint', 10n], ['function', () => {}], ['Date', new Date()],
  ])('未対応値を拒否する: $0', (_label, bad) => {
    expect(() => canonicalize({ v: bad })).toThrow()
  })

  it('循環参照を拒否する', () => {
    const x = {}; x.self = x
    expect(() => canonicalize(x)).toThrow('canon_circular_reference')
  })

  it('Unicode正規化を行わず合成・分解・旧字体・IVSが別digestになる', () => {
    expect(canonicalDigest('é')).not.toBe(canonicalDigest('e\u0301'))
    expect(canonicalDigest('髙')).not.toBe(canonicalDigest('高'))
    expect(canonicalDigest('か\uE0100')).not.toBe(canonicalDigest('か'))
  })

  it('canonicalization versionをプリイメージに含める', () => {
    const d = canonicalDigest({ a: 1 })
    expect(d).toHaveLength(64)
    expect(d).toBe(sha256Utf8(`{"canonicalization":"${CANON_VERSION}","value":{"a":1}}`))
  })
})

describe('H4 DTO・H5・PDP (Vitest Unit)', () => {
  it('H4は許可リスト項目のみでEvidenceや内部budgetIdを含まない', () => {
    const s = JSON.stringify(dto())
    expect(s).not.toContain('secret-letter')
    expect(s).not.toContain('secret-internal-budget')
    expect(() => h4OcrEvalDtoSchema.parse({ ...dto(), apiKey: 'x' })).toThrow()
  })

  it('PDPはdeny/unknown/exceptionを区別して全てallowed=falseにする', () => {
    expect(evaluatePdp(baseContext()).allowed).toBe(true)
    const unknownC = baseContext(); unknownC.rights.effect = 'unknown'
    expect(evaluatePdp(unknownC)).toMatchObject({ allowed: false, outcomeKind: 'unknown' })
    const prohC = baseContext(); prohC.rights.effect = 'prohibit'
    expect(evaluatePdp(prohC)).toMatchObject({ allowed: false, outcomeKind: 'deny' })
    const exC = baseContext()
    Object.defineProperty(exC, 'rights', { get() { throw new Error('boom') } })
    expect(evaluatePdp(exC)).toMatchObject({ allowed: false, outcomeKind: 'exception', reasons: ['POLICY_EVALUATION_FAILED'] })
  })

  it('vi.spyOnでPDP例外時に例外メッセージが外へ漏れないことを検証する', () => {
    const spy = vi.fn(() => { throw new Error('SENSITIVE_INTERNAL_DETAIL') })
    const r = (() => { try { return spy() } catch { return evaluatePdp(new Proxy({}, { get() { throw new Error('SECRET') } })) } })()
    expect(r.allowed).toBe(false)
    expect(JSON.stringify(r)).not.toContain('SECRET')
    expect(spy).toHaveBeenCalledTimes(1)
  })
})
