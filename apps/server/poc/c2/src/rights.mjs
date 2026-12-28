import { sha256Utf8 } from './canon.mjs'

// DBから権利ルール版を読み込む（管理RLSなし。業務読み取りはc2_appのSELECT権限で実行可能）
export async function insertRightsRevision(admin, { subjectKey, rules, evidence, createdBy = 'owner-test' }) {
  const content = { subjectKey, rules, evidence }
  const hash = sha256Utf8(JSON.stringify(content))
  const { rows } = await admin.query(
    `insert into c2_poc.rights_revisions (subject_key, revision_no, rules, evidence, content_sha256, created_by)
     values ($1, (select coalesce(max(revision_no),0)+1 from c2_poc.rights_revisions where subject_key=$1), $2::jsonb, $3::jsonb, $4, $5)
     returning id, revision_no, subject_key, content_sha256`,
    [subjectKey, JSON.stringify(rules), JSON.stringify(evidence), hash, createdBy],
  )
  return rows[0]
}

export async function insertEdges(admin, edges) {
  for (const [p, c, rel] of edges) {
    await admin.query(`insert into c2_poc.rights_edges (parent_key, child_key, relation) values ($1,$2,$3) on conflict do nothing`, [p, c, rel])
  }
}

export async function loadGraph(admin, roots, { pinnedRevisionIds } = {}) {
  // rootsから親方向（child_key -> parent_key）へ全探索。循環は経路集合で判定し、ダイヤモンド合流と区別する
  const edgeRows = (await admin.query(`select parent_key, child_key, relation from c2_poc.rights_edges`)).rows
  const parentsOf = new Map()
  for (const e of edgeRows) {
    if (!parentsOf.has(e.child_key)) parentsOf.set(e.child_key, [])
    parentsOf.get(e.child_key).push(e.parent_key)
  }

  const visiting = new Set()
  const visited = new Set()
  const allNodes = new Set()
  const cycleNodes = new Set()
  const missingParents = new Set()

  // グラフ上の親キーのうちルール版が存在しないものは、到達可能な祖先の範囲内でのみ欠損親として記録する
  const existingSubjectRows = (await admin.query(`select distinct subject_key from c2_poc.rights_revisions`)).rows
  const knownSubjects = new Set(existingSubjectRows.map((r) => r.subject_key))

  const walk = (node) => {
    if (!knownSubjects.has(node)) { missingParents.add(node); return }
    if (visiting.has(node)) { cycleNodes.add(node); return }
    if (visited.has(node)) return
    visiting.add(node)
    allNodes.add(node)
    for (const p of parentsOf.get(node) || []) walk(p)
    visiting.delete(node)
    visited.add(node)
  }
  for (const r of roots) walk(r)

  const subjectKeys = [...allNodes].sort()
  const revisions = (await admin.query(
    pinnedRevisionIds
      ? `select * from c2_poc.rights_revisions where id = any($1::uuid[])`
      : `select distinct on (subject_key) * from c2_poc.rights_revisions where subject_key = any($1::text[]) order by subject_key, revision_no desc`,
    pinnedRevisionIds ? [pinnedRevisionIds] : [subjectKeys],
  )).rows
  return { subjectKeys, revisions, cycleNodes: [...cycleNodes], missingParents: [...missingParents] }
}

// ルールの適用条件判定（対象action・purpose・Provider/モデル・時刻・リージョン・保持/学習条件）
export function ruleMatches(rule, ctx, nowMs) {
  if (rule.action !== 'external-ai-transfer') return false
  if (rule.validUntilMs !== undefined && nowMs >= rule.validUntilMs) return 'expired'
  if (rule.reviewDueAtMs !== undefined && nowMs >= rule.reviewDueAtMs) return 'expired'
  if (rule.purposes && !rule.purposes.includes(ctx.purpose)) return false
  // prohibitのproviderIdsは「禁止が適用される対象範囲」。permitのproviderIdsは「許可の上限（制約）」であり、要求Provider外では積集合判定で絞り込む
  if (rule.effect === 'prohibit' && rule.providerIds && !rule.providerIds.includes(ctx.finalProviderId) && !rule.providerIds.includes(ctx.profileKey)) return false
  if (rule.gatewayIds && !rule.gatewayIds.includes(ctx.gatewayId)) return false
  if (rule.models && !rule.models.includes(ctx.modelId)) return false
  if (rule.regions && !(ctx.processingRegions || []).some((r) => rule.regions.includes(r))) return false
  if (rule.retentionPolicies && !rule.retentionPolicies.includes(ctx.retentionPolicy)) return false
  if (rule.trainingPolicies && !rule.trainingPolicies.includes(ctx.trainingPolicy)) return false
  return true
}

export function evaluateEffectiveRights(graph, ctx, nowMs, evidenceExistsFn) {
  const { revisions, cycleNodes, missingParents } = graph
  if (cycleNodes.length || missingParents.length) {
    return { effect: 'unknown', graphInvalid: true, cycleNodes, missingParents, revisionIds: revisions.map((r) => r.id), details: 'cycle-or-missing-parent' }
  }

  let sawProhibit = false
  let sawUnknown = false
  let sawExpired = false
  let hasConflict = false
  let hasMissingEvidence = false
  let hasExpired = false
  const applicableProviderSets = []
  const evidenceIdsUsed = []
  const revisionIdsUsed = []
  let matchedRuleCount = 0

  for (const rev of revisions) {
    revisionIdsUsed.push(rev.id)
    const evMap = new Map((rev.evidence || []).map((e) => [e.id, e]))
    const rules = Array.isArray(rev.rules) ? rev.rules.filter((r) => r.action === 'external-ai-transfer') : []
    if (rules.length === 0) sawUnknown = true
    for (const rule of rules) {
      const m = ruleMatches(rule, ctx, nowMs)
      if (m === false) continue
      matchedRuleCount += 1
      if (m === 'expired') { hasExpired = true; sawUnknown = true; continue }
      // Evidence検証：少なくとも1件の根拠があり、参照IDが実在し、確認期限も切れていること
      const ids = rule.evidenceIds || []
      const evidenceOk = ids.length > 0 && ids.every((id) => {
        const ev = evMap.get(id)
        if (!ev) return false
        if (ev.reviewDueAtMs !== undefined && nowMs >= ev.reviewDueAtMs) return false
        if (ev.evidenceArtifactId && evidenceExistsFn && !evidenceExistsFn(ev.evidenceArtifactId)) return false
        return true
      })
      if (!evidenceOk) { hasMissingEvidence = true; sawUnknown = true }
      // 未対応の自由記述・未知条件は条件未達（Fail-Closed）
      const conds = rule.constraints || []
      for (const cond of conds) {
        if (typeof cond !== 'object' || !['zero-data-retention', 'no-model-training', 'research-purpose-only', 'manual-review-confirmed'].includes(cond.type)) {
          hasConflict = true; sawUnknown = true
        }
      }
      if (rule.effect === 'prohibit') { sawProhibit = true }
      else if (rule.effect === 'unknown' || !evidenceOk) { sawUnknown = true }
      else if (rule.effect === 'permit') {
        // Provider制限は積集合（子の広い許可で親の狭い制限を緩和しない）
        if (rule.providerIds) applicableProviderSets.push(new Set(rule.providerIds))
      } else {
        sawUnknown = true
      }
    }
  }

  // 競合検出：同一ルール版内でpermitとprohibitが同一条件集合に対して両方書かれていてもprohibit優先（明示禁止優先）。
  // Providerの許可集合の積集合を計算
  let allowedProviders = null
  if (applicableProviderSets.length) {
    allowedProviders = [...applicableProviderSets[0]].filter((x) => applicableProviderSets.every((s) => s.has(x)))
    if (allowedProviders.length === 0) hasConflict = true
  }

  const ctxProviderMatches = allowedProviders ? allowedProviders.includes(ctx.profileKey) || allowedProviders.includes(ctx.finalProviderId) : true
  // 存在するルールがどれも現在の操作・目的・対象Provider等に適用されない場合、または親子のProvider許可集合の積集合外の場合もDefault Deny
  if (matchedRuleCount === 0 || !ctxProviderMatches) sawUnknown = true

  const effect = sawProhibit ? 'prohibit' : sawUnknown || revisions.length === 0 ? 'unknown' : 'permit'
  return {
    effect,
    graphInvalid: false,
    cycleNodes: [],
    missingParents: [],
    hasConflict,
    hasMissingEvidence,
    hasExpired,
    allowedProviders,
    evidenceIdsUsed,
    revisionIds: [...new Set(revisionIdsUsed)],
    ctxProviderMatches,
  }
}

// 既存DBの parent_artifact_id だけを辿る単一親来歴（限界比較用）
export async function traceSingleParentLineage(admin, artifactId) {
  const ids = []
  let cur = artifactId
  const seen = new Set()
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    ids.push(cur)
    const r = await admin.query(`select parent_artifact_id as p from siso.artifacts where id=$1`, [cur])
    cur = r.rows[0]?.p || null
  }
  return ids
}
