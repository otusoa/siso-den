// 製品 src/auth/auth.ts の mayRead / canRequestOcr / isOwner と同一の純粋判定。
// 子プロセスで better-auth / drizzle-orm 全体を動的読み込みしないために切り出し、S7で製品実装との完全一致を検証する。
export function mayRead(actor, visibility) {
  if (!actor || actor.stopped || !['owner', 'researcher', 'member'].includes(actor.role)) return false
  if (visibility === 'member') return true
  if (visibility === 'owner') return actor.role === 'owner'
  return actor.role === 'owner' || actor.role === 'researcher'
}
export function isOwner(actor) {
  return Boolean(actor && actor.role === 'owner' && !actor.stopped)
}
export function canRequestOcr(actor, visibility) {
  return mayRead(actor, visibility) && (actor.role === 'owner' || actor.role === 'researcher')
}
