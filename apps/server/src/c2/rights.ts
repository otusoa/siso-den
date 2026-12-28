import { z } from 'zod'
import { canonicalDigest } from './canon.ts'
import { createRightsRevisionRequestSchema, type CreateRightsRevisionRequest, type RightsRule } from '@siso-den/shared'
import type { Pool } from 'pg'
import type { Actor } from '../auth/auth.ts'
import { withTx, type Queryable } from './tx.ts'

// 権利ルール版の content_sha256 は siso-canon-v1 の canonicalDigest（jsonb::text をハッシュしない）。
export function rightsContentDigest(rules: unknown, evidence: unknown): string {
  return canonicalDigest({ rules, evidence })
}

type RightsEvalRow = {
  id: string
  rules: unknown
  evidence: unknown
  content_sha256: string
}

export type EffectiveRights = {
  effect: 'permit' | 'prohibit' | 'unknown'
  graphInvalid: boolean
  hasConflict: boolean
  hasMissingEvidence: boolean
  hasExpired: boolean
  revisionIds: string[]
}

export type RightsRuleMatchCtx = {
  purpose: string
  profileKey: string
  finalProviderId: string
  gatewayId: string
  modelId: string
  processingRegions: string[]
  retentionPolicy: string
  trainingPolicy: string
}

type RuleShape = {
  action?: string
  effect?: string
  validUntilMs?: number
  reviewDueAtMs?: number
  purposes?: string[]
  providerIds?: string[]
  gatewayIds?: string[]
  models?: string[]
  regions?: string[]
  retentionPolicies?: string[]
  trainingPolicies?: string[]
  evidenceIds?: string[]
  constraints?: unknown[]
}

type EvidenceShape = {
  id: string
  reviewDueAtMs?: number
  evidenceArtifactId?: string
}

// ルール適用条件（PoC rights.mjs の検証済みロジックを維持）
export function ruleMatches(rule: RuleShape, ctx: RightsRuleMatchCtx, nowMs: number): boolean | 'expired' {
  if (rule.action !== 'external-ai-transfer') return false
  if (rule.validUntilMs !== undefined && nowMs >= rule.validUntilMs) return 'expired'
  if (rule.reviewDueAtMs !== undefined && nowMs >= rule.reviewDueAtMs) return 'expired'
  if (rule.purposes && !rule.purposes.includes(ctx.purpose)) return false
  // prohibit の providerIds は禁止適用範囲、permit の providerIds は許可上限（後段の積集合で制約）として扱う
  if (rule.effect === 'prohibit' && rule.providerIds && !rule.providerIds.includes(ctx.finalProviderId) && !rule.providerIds.includes(ctx.profileKey)) return false
  if (rule.gatewayIds && !rule.gatewayIds.includes(ctx.gatewayId)) return false
  if (rule.models && !rule.models.includes(ctx.modelId)) return false
  if (rule.regions && !(ctx.processingRegions || []).some(r => rule.regions!.includes(r))) return false
  if (rule.retentionPolicies && !rule.retentionPolicies.includes(ctx.retentionPolicy)) return false
  if (rule.trainingPolicies && !rule.trainingPolicies.includes(ctx.trainingPolicy)) return false
  return true
}

export function evaluateEffectiveRights(
  graph: { revisions: RightsEvalRow[]; cycleNodes: string[]; missingParents: string[]; graphInvalid?: boolean },
  ctx: RightsRuleMatchCtx,
  nowMs: number,
  evidenceExistsFn: (artifactId: string) => boolean,
): EffectiveRights & { ctxProviderMatches: boolean; allowedProviders: string[] | null } {
  const { revisions, cycleNodes, missingParents } = graph
  if (graph.graphInvalid || cycleNodes.length || missingParents.length) {
    return {
      effect: 'unknown', graphInvalid: true, hasConflict: false, hasMissingEvidence: false, hasExpired: false,
      revisionIds: revisions.map(r => r.id), ctxProviderMatches: false, allowedProviders: null,
    }
  }

  let sawProhibit = false
  let sawUnknown = false
  let hasConflict = false
  let hasMissingEvidence = false
  let hasExpired = false
  const applicableProviderSets: Set<string>[] = []
  const revisionIdsUsed: string[] = []
  let matchedRuleCount = 0

  for (const rev of revisions) {
    revisionIdsUsed.push(rev.id)
    const evidenceArr = Array.isArray(rev.evidence) ? (rev.evidence as EvidenceShape[]) : []
    const evMap = new Map(evidenceArr.map(e => [e.id, e]))
    const rules = Array.isArray(rev.rules) ? (rev.rules as RuleShape[]).filter(r => r.action === 'external-ai-transfer') : []
    if (rules.length === 0) sawUnknown = true
    for (const rule of rules) {
      const m = ruleMatches(rule, ctx, nowMs)
      if (m === false) continue
      matchedRuleCount += 1
      if (m === 'expired') { hasExpired = true; sawUnknown = true; continue }
      const ids = rule.evidenceIds || []
      const evidenceOk = ids.length > 0 && ids.every((id) => {
        const ev = evMap.get(id)
        if (!ev) return false
        if (ev.reviewDueAtMs !== undefined && nowMs >= ev.reviewDueAtMs) return false
        if (ev.evidenceArtifactId && !evidenceExistsFn(ev.evidenceArtifactId)) return false
        return true
      })
      if (!evidenceOk) { hasMissingEvidence = true; sawUnknown = true }
      for (const cond of rule.constraints || []) {
        const type = (cond as { type?: unknown })?.type
        if (typeof cond !== 'object' || cond === null || !['zero-data-retention', 'no-model-training', 'research-purpose-only', 'manual-review-confirmed'].includes(String(type))) {
          hasConflict = true; sawUnknown = true
        }
      }
      if (rule.effect === 'prohibit') { sawProhibit = true }
      else if (rule.effect === 'unknown' || !evidenceOk) { sawUnknown = true }
      else if (rule.effect === 'permit') {
        if (rule.providerIds) applicableProviderSets.push(new Set(rule.providerIds))
      } else {
        sawUnknown = true
      }
    }
  }

  let allowedProviders: string[] | null = null
  if (applicableProviderSets.length) {
    allowedProviders = [...applicableProviderSets[0]].filter(x => applicableProviderSets.every(s => s.has(x)))
    if (allowedProviders.length === 0) hasConflict = true
  }

  const ctxProviderMatches = allowedProviders ? allowedProviders.includes(ctx.profileKey) || allowedProviders.includes(ctx.finalProviderId) : true
  if (matchedRuleCount === 0 || !ctxProviderMatches) sawUnknown = true

  const effect = sawProhibit ? 'prohibit' : sawUnknown || revisions.length === 0 ? 'unknown' : 'permit'
  return {
    effect,
    graphInvalid: false,
    hasConflict,
    hasMissingEvidence,
    hasExpired,
    allowedProviders,
    revisionIds: [...new Set(revisionIdsUsed)].sort(),
    ctxProviderMatches,
  }
}

// S9-04 物理モデル上の派生グラフ読み込み：
// - ノードは source:<id> と artifact:<uuid>。artifact の親は source・parent_artifact_id・artifact_input_relations の全て
// - source:<sid> ノードには source 共通ルール（artifact_id IS NULL）の存在を必須とし、未登録なら Default Deny（missingParents）
// - artifact 固有ルール（artifact_id 指定）はそのノードの追加制約としてのみ評価し、存在しない場合は継承のみに従う
export async function resolveCurrentRights(
  queryable: Queryable,
  sourceId: number,
  rootArtifactIds: string[],
  ctx: RightsRuleMatchCtx,
  nowMs: number,
  lockRevisions = false,
) {
  const artifactCache = new Map<string, { id: string; sourceId: number; parentArtifactId: string | null } | null>()
  const relParentsCache = new Map<string, string[]>()
  const loadArtifactsBatch = async (ids: string[]) => {
    const missing = [...new Set(ids)].filter(id => !artifactCache.has(id))
    if (!missing.length) return
    const rows = (await queryable.query(
      `select id, source_id, parent_artifact_id from siso.artifacts where id = any($1::uuid[])`, [missing],
    )).rows as Array<{ id: string; source_id: number; parent_artifact_id: string | null }>
    const relRows = (await queryable.query(
      `select child_artifact_id, parent_artifact_id from siso.artifact_input_relations where child_artifact_id = any($1::uuid[])`, [missing],
    )).rows as Array<{ child_artifact_id: string; parent_artifact_id: string }>
    for (const id of missing) { artifactCache.set(id, null); relParentsCache.set(id, []) }
    for (const r of rows) artifactCache.set(r.id, { id: r.id, sourceId: r.source_id, parentArtifactId: r.parent_artifact_id })
    for (const r of relRows) relParentsCache.get(r.child_artifact_id)?.push(r.parent_artifact_id)
  }
  await loadArtifactsBatch(rootArtifactIds)

  const visited = new Set<string>()
  const visiting = new Set<string>()
  const allNodes = new Set<string>()
  const cycleNodes = new Set<string>()
  const missingParents = new Set<string>()
  const artifactNodeIds = new Set<string>()
  const sourceNodeIds = new Set<number>([sourceId])
  const knownSourcesRows = (await queryable.query(`select id from siso.sources where id = any($1::int[])`, [[sourceId]])).rows as Array<{ id: number }>
  const knownSources = new Set(knownSourcesRows.map(r => r.id))

  const parentsOfNode = async (node: string): Promise<string[] | null> => {
    if (node.startsWith('source:')) {
      const sid = Number(node.slice(7))
      return knownSources.has(sid) ? [] : null
    }
    const aid = node.slice(9)
    if (!artifactCache.has(aid)) await loadArtifactsBatch([aid])
    const meta = artifactCache.get(aid)
    if (!meta) return null
    return [
      `source:${meta.sourceId}`,
      ...(meta.parentArtifactId ? [`artifact:${meta.parentArtifactId}`] : []),
      ...(relParentsCache.get(aid) ?? []).map(pid => `artifact:${pid}`),
    ]
  }

  // 親方向への深さ上限も設け、異常に深い連鎖でも無限ループしないようにする
  const walk = async (node: string, depth: number): Promise<void> => {
    if (depth > 128) { missingParents.add(`depth-limit:${node}`); return }
    if (visiting.has(node)) { cycleNodes.add(node); return }
    if (visited.has(node)) return
    const parents = await parentsOfNode(node)
    if (parents === null) { missingParents.add(node); return }
    visiting.add(node)
    allNodes.add(node)
    if (node.startsWith('artifact:')) {
      artifactNodeIds.add(node.slice(9))
      const meta = artifactCache.get(node.slice(9))!
      sourceNodeIds.add(meta.sourceId)
      knownSources.add(meta.sourceId)
    } else {
      sourceNodeIds.add(Number(node.slice(7)))
    }
    for (const p of parents) {
      if (p.startsWith('source:') && !knownSources.has(Number(p.slice(7)))) {
        const extra = (await queryable.query(`select id from siso.sources where id = $1`, [Number(p.slice(7))])).rows
        if (extra.length) knownSources.add(Number(p.slice(7)))
      }
      await walk(p, depth + 1)
    }
    visiting.delete(node)
    visited.add(node)
  }
  await walk(`source:${sourceId}`, 0)
  for (const aid of rootArtifactIds) await walk(`artifact:${aid}`, 0)
  void allNodes

  const sourceIds = [...sourceNodeIds]
  const artifactIds = [...artifactNodeIds]
  if (lockRevisions) {
    // 新規の個別ルールも含め、登録側と同じキーで入力の全系譜を保護する。
    const scopes = [...sourceIds.map(id => `rights:${id}:-`), ...artifactIds.map(id =>
      `rights:${artifactCache.get(id)!.sourceId}:${id}`,
    )].sort()
    for (const scope of scopes) {
      await queryable.query('select pg_advisory_xact_lock_shared(73970, hashtext($1))', [scope])
    }
  }
  const revRows = (await queryable.query(
    `select id, source_id, artifact_id, rules, evidence, content_sha256
     from siso.rights_rule_revisions
     where source_id = any($1::int[]) and (artifact_id is null or artifact_id = any($2::uuid[]))
     order by coalesce(artifact_id::text, ''), revision_no desc`,
    [sourceIds, artifactIds],
  )).rows as Array<RightsEvalRow & { source_id: number; artifact_id: string | null }>

  const latestByScope = new Map<string, RightsEvalRow & { source_id: number; artifact_id: string | null }>()
  for (const r of revRows) {
    const key = r.artifact_id ? `artifact:${r.artifact_id}` : `source:${r.source_id}`
    if (!latestByScope.has(key)) latestByScope.set(key, r)
  }
  // 到達した source ノードに対して source 共通ルール版が1件も存在しない場合は権利未登録として拒否する
  for (const sid of sourceNodeIds) {
    if (!latestByScope.has(`source:${sid}`)) missingParents.add(`rights-unregistered:source:${sid}`)
  }

  const latestRevisions = [...latestByScope.values()]
  let graphInvalid = false
  for (const r of latestRevisions) {
    if (rightsContentDigest(r.rules, r.evidence) !== r.content_sha256) graphInvalid = true
  }

  // Evidence で参照される証拠 Artifact の実在確認用集合を先に取得し、純粋判定には同期関数を渡す
  const evidenceIds = new Set<string>()
  for (const r of latestRevisions) {
    for (const e of (Array.isArray(r.evidence) ? r.evidence : []) as EvidenceShape[]) {
      if (e.evidenceArtifactId) evidenceIds.add(e.evidenceArtifactId)
    }
  }
  let existingEvidence = new Set<string>()
  if (evidenceIds.size) {
    const evRows = (await queryable.query(`select id from siso.artifacts where id = any($1::uuid[])`, [[...evidenceIds]])).rows as Array<{ id: string }>
    existingEvidence = new Set(evRows.map(r => r.id))
  }

  const evaluatedAt = lockRevisions ? Date.now() : nowMs
  const effective = evaluateEffectiveRights(
    { revisions: latestRevisions, cycleNodes: [...cycleNodes], missingParents: [...missingParents], graphInvalid },
    ctx,
    evaluatedAt,
    id => existingEvidence.has(id),
  )
  return { effective, currentRevisionIds: [...new Set(latestRevisions.map(r => r.id))].sort(), latestRevisions, evaluatedAt }
}

// owner 限定の権利ルール版登録（DBの最新 role/stopped を FOR SHARE ロック下で確認。直接UPDATEは行わず新版を追記する）
export async function registerRightsRevision(
  pool: Pool,
  actor: Actor,
  input: CreateRightsRevisionRequest,
): Promise<{ status: number; code?: string; row?: Record<string, unknown> }> {
  const parsed = createRightsRevisionRequestSchema.parse(input)
  return withTx(pool, async (tx) => {
    const u = (await tx.query(`select role, stopped from siso.auth_user where id=$1 for share`, [actor.id])).rows[0] as { role: string; stopped: boolean } | undefined
    if (!u || u.role !== 'owner' || u.stopped) return { status: 403, code: 'OWNER_ONLY_OPERATION' }

    const src = (await tx.query(`select id from siso.sources where id=$1`, [parsed.sourceId])).rows[0]
    if (!src) return { status: 404, code: 'SOURCE_NOT_FOUND' }
    if (parsed.artifactId) {
      const art = (await tx.query(`select id from siso.artifacts where id=$1 and source_id=$2`, [parsed.artifactId, parsed.sourceId])).rows[0]
      if (!art) return { status: 400, code: 'ARTIFACT_SOURCE_MISMATCH' }
    }
    const evArtifactIds = parsed.evidence.map(e => e.evidenceArtifactId).filter((x): x is string => Boolean(x))
    if (evArtifactIds.length) {
      const found = (await tx.query(`select id from siso.artifacts where id = any($1::uuid[])`, [[...new Set(evArtifactIds)]])).rows
      if (found.length !== new Set(evArtifactIds).size) return { status: 400, code: 'EVIDENCE_ARTIFACT_NOT_FOUND' }
    }
    const evIds = parsed.evidence.map(e => e.id)
    if (new Set(evIds).size !== evIds.length) return { status: 400, code: 'DUPLICATE_EVIDENCE_ID' }

    const scopeKey = `rights:${parsed.sourceId}:${parsed.artifactId ?? '-'}`
    await tx.query(`select pg_advisory_xact_lock(73970, hashtext($1))`, [scopeKey])
    const hash = rightsContentDigest(parsed.rules, parsed.evidence)
    const inserted = (await tx.query(
      `insert into siso.rights_rule_revisions (source_id, artifact_id, revision_no, rules, evidence, content_sha256, created_by)
       values ($1,$2,(select coalesce(max(revision_no),0)+1 from siso.rights_rule_revisions where source_id=$1 and artifact_id is not distinct from $2::uuid),$3::jsonb,$4::jsonb,$5,$6)
       returning id, source_id, artifact_id, revision_no, rules, evidence, content_sha256, created_at`,
      [parsed.sourceId, parsed.artifactId ?? null, JSON.stringify(parsed.rules), JSON.stringify(parsed.evidence), hash, actor.id],
    )).rows[0] as Record<string, unknown>
    return { status: 201, row: toRightsRevisionDto(inserted) }
  })
}

export function toRightsRevisionDto(r: Record<string, unknown>) {
  return {
    id: String(r.id),
    sourceId: Number(r.source_id),
    artifactId: r.artifact_id ? String(r.artifact_id) : null,
    revisionNo: Number(r.revision_no),
    contentSha256: String(r.content_sha256),
    rules: (z.array(z.unknown()).parse(r.rules)) as RightsRule[],
    evidence: r.evidence as CreateRightsRevisionRequest['evidence'],
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  }
}

// 閲覧用：史料共通とArtifact個別の最新Revisionのみを返す
export async function listLatestRightsRevisions(queryable: Queryable, sourceId: number) {
  const rows = (await queryable.query(
    `select distinct on (coalesce(artifact_id::text, '')) id, source_id, artifact_id, revision_no, rules, evidence, content_sha256, created_at
     from siso.rights_rule_revisions
     where source_id = $1
     order by coalesce(artifact_id::text, ''), revision_no desc`,
    [sourceId],
  )).rows as Array<Record<string, unknown>>
  return rows.map(toRightsRevisionDto)
}
