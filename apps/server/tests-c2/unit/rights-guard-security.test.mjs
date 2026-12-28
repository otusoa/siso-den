import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { evaluateEffectiveRights, ruleMatches, rightsContentDigest } from '../../src/c2/rights.ts'
import { classifyIp, validateDnsAnswers, validateLogicalUrl, validateHeadersAndBody, createPinnedLookup } from '../../src/c2/guarded-fetch.ts'
import { findDirectNetworkUsages } from '../../src/c2/static-check.ts'
import { resolveC2LocalStub, isRealProviderFlagRequested } from '../../src/c2/worker.ts'
import { canonicalDigest } from '../../src/c2/canon.ts'
import { repoRoot } from '../helpers.mjs'

const now = 1_000_000
const ctx = { purpose: 'ocr_evaluate', profileKey: 'pk', finalProviderId: 'moonshot-ai', gatewayId: 'opencode-gateway', modelId: 'm1', processingRegions: ['jp'], retentionPolicy: 'zero-retention', trainingPolicy: 'not-used' }
const evOk = (ids) => ids.every(() => true)
const mkRev = (id, rules, evidence = [{ id: 'e1', reviewDueAtMs: now + 10000 }]) => ({
  id, rules: rules.map(r => ({ evidenceIds: ['e1'], ...r })), evidence, content_sha256: '',
})

describe('Rights 継承評価の不変条件（C2-01〜03）', () => {
  it('親prohibitは子permitで上書きできず、permitのproviderIdsは積集合で絞られる', () => {
    const graph = {
      cycleNodes: [], missingParents: [],
      revisions: [
        mkRev('p1', [{ effect: 'prohibit', action: 'external-ai-transfer' }]),
        mkRev('c1', [{ effect: 'permit', action: 'external-ai-transfer', providerIds: ['moonshot-ai'] }]),
      ],
    }
    expect(evaluateEffectiveRights(graph, ctx, now, evOk).effect).toBe('prohibit')

    const intersect = {
      ...graph,
      revisions: [
        mkRev('p2', [{ effect: 'permit', action: 'external-ai-transfer', providerIds: ['moonshot-ai', 'other'] }]),
        mkRev('c2', [{ effect: 'permit', action: 'external-ai-transfer', providerIds: ['other'] }]),
      ],
    }
    // 親は許可するが親子の許可集合の積が現在Providerに合わなければ default deny (unknown)
    const r = evaluateEffectiveRights(intersect, { ...ctx, finalProviderId: 'moonshot-ai' }, now, evOk)
    expect(r.effect).not.toBe('permit')
  })
  it('適用ルール0件・Evidence欠損/期限切れ・未知制約・循環グラフはすべて許可しない', () => {
    const baseRules = [{ effect: 'permit', action: 'external-ai-transfer' }]
    expect(evaluateEffectiveRights({ revisions: [], cycleNodes: [], missingParents: [] }, ctx, now, evOk).effect).toBe('unknown')
    // 操作目的が一致しないルールのみなら適用0件で unknown
    const noMatch = [mkRev('r1', [{ ...baseRules[0], purposes: ['other_purpose'] }])]
    expect(evaluateEffectiveRights({ revisions: noMatch, cycleNodes: [], missingParents: [] }, ctx, now, evOk).effect).toBe('unknown')
    // 欠損Evidence参照
    const missingEv = [mkRev('r2', [{ ...baseRules[0], evidenceIds: ['not-in-evidence'] }])]
    expect(evaluateEffectiveRights({ revisions: missingEv, cycleNodes: [], missingParents: [] }, ctx, now, evOk).effect).toBe('unknown')
    // 証拠Artifact参照が実在しない（evidenceExistsFn=false）
    const evArt = [{ id: 'e1', reviewDueAtMs: now + 1000, evidenceArtifactId: '00000000-0000-4000-8000-000000000099' }]
    expect(evaluateEffectiveRights({ revisions: [mkRev('r3', baseRules, evArt)], cycleNodes: [], missingParents: [] }, ctx, now, () => false).effect).toBe('unknown')
    // 期限切れルール
    const exp = [mkRev('r4', [{ ...baseRules[0], validUntilMs: now - 1 }])]
    expect(evaluateEffectiveRights({ revisions: exp, cycleNodes: [], missingParents: [] }, ctx, now, evOk).hasExpired).toBe(true)
    // 未知constraints
    const cond = [mkRev('r5', [{ ...baseRules[0], constraints: [{ type: 'free-text-allow' }] }])]
    expect(evaluateEffectiveRights({ revisions: cond, cycleNodes: [], missingParents: [] }, ctx, now, evOk).effect).not.toBe('permit')
    // 循環
    expect(evaluateEffectiveRights({ revisions: [mkRev('r6', baseRules)], cycleNodes: ['n1'], missingParents: [] }, ctx, now, evOk).graphInvalid).toBe(true)
  })
  it('prohibitのproviderIdsは指定Provider外には適用されない', () => {
    expect(ruleMatches({ action: 'external-ai-transfer', effect: 'prohibit', providerIds: ['other-ai'] }, ctx, now)).toBe(false)
    expect(ruleMatches({ action: 'external-ai-transfer', effect: 'prohibit', providerIds: ['moonshot-ai'] }, ctx, now)).toBe(true)
  })
  it('権利版content_sha256はsiso-canon-v1 canonicalDigestと一致する', () => {
    expect(rightsContentDigest([{ a: 1 }], [{ id: 'e' }])).toBe(canonicalDigest({ rules: [{ a: 1 }], evidence: [{ id: 'e' }] }))
  })
})

describe('Guarded Fetch の純粋検査・SSRF/DNS対策（C2-07）', () => {
  it('private・loopback・link-local・metadata・IPv4-mapped・ULAを禁止IPと判定する', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.16.0.1', '169.254.169.254', '100.64.1.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '0.0.0.0']) {
      expect(classifyIp(ip).forbidden).toBe(true)
    }
    expect(classifyIp('203.0.113.10').forbidden).toBe(false) // TEST-NET-3 (192.0の特別扱いを踏まえ非RFC1918の公開相当 203.0.113 は通過)
    expect(classifyIp('8.8.8.8').forbidden).toBe(false)
  })
  it('DNS解答の1件でも禁止IPがあれば拒否し、local-stub-pinは127.0.0.1のみ許可する', () => {
    expect(validateDnsAnswers('api.example.com', ['8.8.8.8', '10.0.0.5'], 'internet-external').ok).toBe(false)
    expect(validateDnsAnswers('metadata.google.internal', ['8.8.8.8'], 'internet-external').ok).toBe(false)
    expect(validateDnsAnswers('example.com.', ['8.8.8.8'], 'internet-external').ok).toBe(false)
    expect(validateDnsAnswers('opencode.ai', ['127.0.0.1'], 'local-stub-pin', ['127.0.0.1'])).toMatchObject({ ok: true, pinnedIp: '127.0.0.1' })
    expect(validateDnsAnswers('opencode.ai', ['192.168.0.10'], 'local-stub-pin', ['127.0.0.1']).ok).toBe(false)
  })
  it('URL・メソッド・ヘッダー・実body SHA-256・model の不一致を拒否する', () => {
    expect(validateLogicalUrl('https://opencode.ai/inference/openai/v1/chat/completions', 'https://opencode.ai', '/inference/openai/v1/chat/completions').ok).toBe(true)
    for (const bad of [
      'http://opencode.ai/inference/openai/v1/chat/completions',
      'https://evil.example/inference/openai/v1/chat/completions',
      'https://user:pass@opencode.ai/inference/openai/v1/chat/completions',
      'https://opencode.ai./inference/openai/v1/chat/completions',
      'https://opencode.ai/inference/openai/v1/chat/completions?x=1',
      'https://opencode.ai:8443/inference/openai/v1/chat/completions',
    ]) expect(validateLogicalUrl(bad, 'https://opencode.ai', '/inference/openai/v1/chat/completions').ok).toBe(false)

    const body = JSON.stringify({ model: 'm1', messages: [] })
    const good = { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' }, body, expectedRequestBodySha256: createHash('sha256').update(body).digest('hex'), expectedModel: 'm1', apiKey: 'tok' }
    expect(validateHeadersAndBody(good).ok).toBe(true)
    expect(validateHeadersAndBody({ ...good, headers: { ...good.headers, Host: 'evil' } }).ok).toBe(false)
    expect(validateHeadersAndBody({ ...good, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer other' } }).ok).toBe(false)
    expect(validateHeadersAndBody({ ...good, body: body + ' ' }).ok).toBe(false)
    expect(validateHeadersAndBody({ ...good, expectedModel: 'other' }).ok).toBe(false)
  })
  it('pinned lookup は all:true でも検査済みIP 1件のみを返す', () => {
    const stats = { calls: 0, returned: [] }
    const fn = createPinnedLookup('127.0.0.1', stats)
    let out
    fn('opencode.ai', { all: true }, (err, addrs) => { out = addrs })
    expect(out).toEqual([{ address: '127.0.0.1', family: 4 }])
    expect(stats.calls).toBe(1)
  })
})

describe('H7 依存境界の静的AST検査と通信解禁Fail-Closed（C2-PoC / セクション3）', () => {
  it('C2業務モジュール・C2 APIから直接fetch・http/https importの迂回がない', () => {
    const c2Dir = join(repoRoot, 'apps/server/src/c2')
    const allowedBoundary = new Set(['guarded-fetch.ts', 'local-stub.ts'])
    const targets = readdirSync(c2Dir).filter(f => f.endsWith('.ts') && !allowedBoundary.has(f)).map(f => join(c2Dir, f))
    const apiTargets = [
      join(repoRoot, 'apps/server/src/api/sources/[id]/evaluation-previews.post.ts'),
      join(repoRoot, 'apps/server/src/api/evaluation-previews/[id].get.ts'),
      join(repoRoot, 'apps/server/src/api/evaluation-previews/[id]/confirm.post.ts'),
    ]
    const findings = [...targets, ...apiTargets].flatMap(file => findDirectNetworkUsages(readFileSync(file, 'utf8'), file).map(f => ({ file, ...f })))
    expect(findings).toEqual([])
  })
  it('AST検査自体が fetch・エイリアス・node:https を検出できる（検査器の陰性確認を伴う）', () => {
    expect(findDirectNetworkUsages("const f = fetch; await f('https://example.com'); import https from 'node:https'")).toHaveLength(2)
  })
  it('ローカルstub URLは 127.0.0.1 HTTP のみ許可し、実Provider接続フラグは検出される', () => {
    expect(resolveC2LocalStub('http://127.0.0.1:18080')).toEqual({ host: '127.0.0.1', port: 18080 })
    expect(resolveC2LocalStub('https://opencode.ai')).toBeNull()
    expect(resolveC2LocalStub('http://localhost:8080')).toBeNull()
    expect(resolveC2LocalStub('http://10.0.0.1:8080')).toBeNull()
    expect(resolveC2LocalStub(undefined)).toBeNull()
    expect(isRealProviderFlagRequested({ SISO_C2_REAL_PROVIDER_ENABLED: 'true' })).toBe(true)
    expect(isRealProviderFlagRequested({ SISO_C2_REAL_PROVIDER_ENABLED: 'false' })).toBe(false)
    expect(isRealProviderFlagRequested({})).toBe(false)
  })
})

import { createHash } from 'node:crypto'
