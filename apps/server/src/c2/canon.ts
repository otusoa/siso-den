import { createHash } from 'node:crypto'
import { sha256Hex } from '../evaluation/manifest.ts'

// C2-PoC-04 確定仕様 `siso-canon-v1`（PoC canon.mjs と同一の規則）。
// - キーをUTF-16コードユニット順で再帰ソート、配列順は維持
// - 安全な整数のみ許可（浮動小数・NaN・Infinity・-0の負符号を拒否/正規化しない→-0は0へ統一）
// - undefined・非プレーンオブジェクト・循環参照・疎配列・孤立サロゲートを拒否
// - Unicode正規化は一切行わない（AI-G8）
export const CANON_VERSION = 'siso-canon-v1'

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

export function canonicalize(value: unknown): string {
  const seen = new WeakSet<object>()
  const visit = (v: unknown): string => {
    if (v === null || typeof v === 'boolean') return JSON.stringify(v)
    if (typeof v === 'string') {
      if (LONE_SURROGATE.test(v)) throw new Error('canon_lone_surrogate_not_allowed')
      return JSON.stringify(v)
    }
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || !Number.isSafeInteger(v)) throw new Error(`canon_non_safe_integer:${v}`)
      return Object.is(v, -0) ? '0' : String(v)
    }
    if (Array.isArray(v)) {
      if (seen.has(v)) throw new Error('canon_circular_reference')
      seen.add(v)
      const out: string[] = []
      for (let i = 0; i < v.length; i++) {
        if (!(i in v)) throw new Error('canon_sparse_array_hole')
        out.push(visit(v[i]))
      }
      seen.delete(v)
      return `[${out.join(',')}]`
    }
    if (typeof v === 'object') {
      const obj = v as Record<string, unknown>
      const proto = Object.getPrototypeOf(obj)
      if (proto !== Object.prototype && proto !== null) {
        throw new Error('canon_unsupported_object_type:plain_object_only')
      }
      if (seen.has(obj)) throw new Error('canon_circular_reference')
      seen.add(obj)
      const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      const parts = keys.map(k => `${JSON.stringify(k)}:${visit(obj[k])}`)
      seen.delete(obj)
      return `{${parts.join(',')}}`
    }
    throw new Error(`canon_unsupported_type:${typeof v}`)
  }
  return visit(value)
}

// digest対象に canonicalization version 自体をエンベロープへ同梱する（jsonb::text のキー順整形に依存しない）
export function canonicalDigest(value: unknown): string {
  const preimage = canonicalize({ canonicalization: CANON_VERSION, value })
  return createHash('sha256').update(preimage, 'utf8').digest('hex')
}

export { sha256Hex }
export function sha256Bytes(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex')
}
