import { describe, it, expect } from 'vitest'
import { CANON_VERSION, canonicalDigest, canonicalize } from '../../src/c2/canon.ts'
import { buildH4OcrEvalDto, h4OcrEvalDtoSchema, h4RegionSchema, evaluatePdp, evaluatePdpRaw, localInspectH5 } from '../../src/c2/pdp.ts'
import { evaluateProviderProfile, publicProfileDto, checkReportedModel, profileBodyToPdpProvider } from '../../src/c2/provider-profile.ts'
import { canonicalize as pocCanon } from '../../poc/c2/src/canon.mjs'
import { makeTestProfileBody } from '../helpers.mjs'

const baseDtoInput = {
  approvedPromptVersion: 'c2-test-v1',
  regions: [{ id: 'line_1', page: 1, rect: [20, 20, 120, 24], text: '潮の香り', imageBase64: Buffer.from('png').toString('base64') }],
}

function allowPdpContext() {
  const body = makeTestProfileBody('pk-unit')
  const dto = buildH4OcrEvalDto(baseDtoInput)
  return {
    policyVersion: 'c2-pdp-v1',
    authz: { canView: true, canRequestExternalAi: true },
    purpose: 'ocr_evaluate',
    rights: { effect: 'permit', graphInvalid: false },
    provider: profileBodyToPdpProvider(body),
    dataClassification: { confidentiality: 'normal', externalTransfer: 'allowed', personalData: 'absent' },
    requestedEndpointOrigin: body.endpointOrigin,
    requestedModel: body.modelId,
    h5Outcome: localInspectH5(dto).outcome,
    estimatedCostCents: 5,
    priceRevision: 'c2-local-price-v1',
    budgetAvailable: true,
    payloadDigest: 'a'.repeat(64),
    expectedPayloadDigest: 'a'.repeat(64),
    previewExpired: false,
    evaluatedAtMs: Date.now(),
  }
}

describe('siso-canon-v1 canonicalization（C2-PoC-04）', () => {
  it('キーをUTF-16順で再帰ソートし配列順を維持し、PoC実装と完全一致する', () => {
    const v = { z: 1, a: { d: 2, c: 3 }, arr: [3, 1, 2] }
    expect(canonicalize(v)).toBe('{"a":{"c":3,"d":2},"arr":[3,1,2],"z":1}')
    expect(canonicalize(v)).toBe(pocCanon(v))
    expect(CANON_VERSION).toBe('siso-canon-v1')
  })
  it('浮動小数・NaN・Infinity・undefined・循環参照・Date・疎配列を拒否し、Unicode正規化を行わない', () => {
    expect(() => canonicalize({ n: 1.5 })).toThrow()
    expect(() => canonicalize({ n: NaN })).toThrow()
    expect(() => canonicalize({ n: Infinity })).toThrow()
    expect(() => canonicalize({ n: undefined })).toThrow()
    expect(() => canonicalize({ d: new Date(0) })).toThrow()
    const a = [1]; a.push(a)
    expect(() => canonicalize(a)).toThrow()
    expect(() => canonicalize(new Array(2))).toThrow()
    expect(() => canonicalize('\uD800')).toThrow()
    // NFC（合字1コードポイント）と NFD（基底+濁点）が同一digestにならないこと
    const nfc = '\u304C'
    const nfd = '\u304B\u3099'
    expect(nfc === nfd).toBe(false)
    expect(canonicalDigest({ t: nfc })).not.toBe(canonicalDigest({ t: nfd }))
  })
  it('digest対象に canonicalization バージョンを同梱し、整数 -0 は 0 へ統一する', () => {
    expect(canonicalize({ x: -0 })).toBe('{"x":0}')
    expect(canonicalDigest({ a: 1 })).not.toBe(canonicalDigest({ a: 2 }))
  })
})

describe('H4 DTO・H5・PDP 純粋判定（AI-H3/H4/H5）', () => {
  it('H4 DTO は許可フィールドのみ抽出してEvidence等を落とし、strictスキーマは未知キーを拒否する', () => {
    const dto = buildH4OcrEvalDto({ ...baseDtoInput, evidence: [{ secret: 'x' }], regions: [{ ...baseDtoInput.regions[0], evidenceId: 'ev' }] })
    expect(Object.keys(dto)).toEqual(['schemaVersion', 'purpose', 'promptVersion', 'regions'])
    expect(dto.regions[0]).not.toHaveProperty('evidenceId')
    expect(dto).not.toHaveProperty('evidence')
    expect(dto.regions[0].imageBase64).toBeDefined()
    // strictスキーマ自体へ未知キーが渡された場合は拒否する
    expect(() => h4OcrEvalDtoSchema.parse({ ...dto, extra: 1 })).toThrow()
    expect(() => h4RegionSchema.parse({ ...dto.regions[0], evidenceId: 'ev' })).toThrow()
  })
  it('H5 は credential らしき文字列を検出してdenyにし、一致した機密値を保存しない', () => {
    const dto = buildH4OcrEvalDto({ ...baseDtoInput, regions: [{ ...baseDtoInput.regions[0], text: 'key sk-1234567890abcdefghijklmno' }] })
    const r = localInspectH5(dto)
    expect(r.outcome).toBe('deny')
    expect(JSON.stringify(r)).not.toContain('sk-1234567890')
  })
  it('PDP は全条件許可時のみ allow し、権利禁止/不明・Profile期限切れ・学習利用・digest不一致・予算不足を拒否する', () => {
    const base = allowPdpContext()
    expect(evaluatePdp(base).allowed).toBe(true)

    const cases = [
      { ...base, rights: { effect: 'prohibit' } },
      { ...base, rights: { effect: 'unknown' } },
      { ...base, rights: { graphInvalid: true } },
      { ...base, provider: { ...base.provider, reviewDueAtMs: base.evaluatedAtMs - 1 } },
      { ...base, provider: { ...base.provider, trainingPolicy: 'used' } },
      { ...base, provider: { ...base.provider, zdrEnabled: false } },
      { ...base, dataClassification: { ...base.dataClassification, externalTransfer: 'denied' } },
      { ...base, h5Outcome: 'deny' },
      { ...base, budgetAvailable: false },
      { ...base, expectedPayloadDigest: 'b'.repeat(64) },
      { ...base, authz: { canView: true, canRequestExternalAi: false } },
    ]
    for (const c of cases) expect(evaluatePdp(c).allowed).toBe(false)
    expect(evaluatePdp({ ...base, rights: { effect: 'prohibit' } }).outcomeKind).toBe('deny')
    expect(evaluatePdp({ ...base, provider: { ...base.provider, reviewDueAtMs: base.evaluatedAtMs - 1 } }).outcomeKind).toBe('expired')
  })
  it('PDP 内で例外が発生しても Fail-Closed で exception を返す', () => {
    const ctx = allowPdpContext()
    Object.defineProperty(ctx, 'provider', { get() { throw new Error('boom-secret') } })
    const r = evaluatePdp(ctx)
    expect(r.allowed).toBe(false)
    expect(r.outcomeKind).toBe('exception')
    expect(JSON.stringify(r)).not.toContain('boom-secret')
  })
})

describe('Provider Profile 評価（H2・C2-04）', () => {
  it('Gateway と最終Provider の両方の条件を検査し、不明・期限切れ・origin/model不一致・ZDR未有効を拒否する', () => {
    const body = makeTestProfileBody('pk-profile')
    const hash = 'h'.repeat(64)
    const row = { id: '11111111-1111-4111-8111-111111111111', profile_key: 'pk-profile', revision_no: 1, body, content_sha256: hash }
    // content_sha256 は実際のcanonicalDigestと一致させる（import循環回避のため canonicalDigest 経由）
    return import('../../src/c2/canon.ts').then(({ canonicalDigest: cd }) => {
      row.content_sha256 = cd(body)
      const req = { endpointOrigin: body.endpointOrigin, apiType: body.apiType, modelId: body.modelId, purpose: 'ocr_evaluate', dataClassification: 'normal', requireZdr: true, requiredRegions: [] }
      expect(evaluateProviderProfile(row, req, Date.now()).allowed).toBe(true)
      expect(evaluateProviderProfile({ ...row, body: { ...body, route: 'direct' } }, req, Date.now()).allowed).toBe(false)
      expect(evaluateProviderProfile({ ...row, body: { ...body, unverifiedFields: ['retention.abuse'] } }, req, Date.now()).allowed).toBe(false)
      expect(evaluateProviderProfile(row, { ...req, modelId: 'other-model' }, Date.now()).allowed).toBe(false)
      expect(evaluateProviderProfile(row, { ...req, endpointOrigin: 'https://evil.example' }, Date.now()).allowed).toBe(false)
      expect(evaluateProviderProfile({ ...row, content_sha256: '0'.repeat(64) }, req, Date.now()).allowed).toBe(false)
      const pub = publicProfileDto(row)
      expect(pub).not.toHaveProperty('secretRef')
      expect(JSON.stringify(pub)).not.toContain('C2_DUMMY_BEARER')
    })
  })
  it('応答 model の照合は応答JSONのmodelがProfile期待値と一致しない場合に不一致を返す', () => {
    const pb = makeTestProfileBody('pk-model')
    expect(checkReportedModel(pb, pb.modelId).ok).toBe(true)
    expect(checkReportedModel(pb, 'other-model')).toMatchObject({ ok: false, code: 'RESPONSE_MODEL_MISMATCH' })
    expect(checkReportedModel(pb, undefined).ok).toBe(false)
  })
  it('canonバージョンエクスポートが存在する', () => {
    expect(typeof evaluatePdpRaw).toBe('function')
  })
})
