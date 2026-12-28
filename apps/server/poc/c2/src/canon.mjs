import { createHash } from 'node:crypto'

// C2-PoC-04 確定仕様 `siso-canon-v1`。
// - キーをUTF-16コードユニット順で再帰ソート
// - 配列の順序は維持
// - 数値は安全な整数のみ許可（金額は整数セント、浮動小数は拒否、-0は0へ統一）
// - undefined / NaN / Infinity / BigInt / function / symbol / 非プレーンオブジェクト / 循環参照を拒否
// - Unicode正規化を一切行わない（NFC/NFD/NFKCは呼ばない）
// - 孤立サロゲートは拒否（I-JSON整合）
export const CANON_VERSION = 'siso-canon-v1'

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

export function canonicalize(value) {
  const seen = new WeakSet()
  const visit = (v) => {
    if (v === null || typeof v === 'boolean') return JSON.stringify(v)
    if (typeof v === 'string') {
      if (LONE_SURROGATE.test(v)) throw new Error('canon_lone_surrogate_not_allowed')
      // JSON.stringifyはエスケープ規則が決定的で、Unicode正規化は行わない
      return JSON.stringify(v)
    }
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || !Number.isSafeInteger(v)) throw new Error(`canon_non_safe_integer:${v}`)
      return Object.is(v, -0) ? '0' : String(v)
    }
    if (Array.isArray(v)) {
      if (seen.has(v)) throw new Error('canon_circular_reference')
      seen.add(v)
      const out = []
      for (let i = 0; i < v.length; i++) {
        if (!(i in v)) throw new Error('canon_sparse_array_hole')
        out.push(visit(v[i]))
      }
      seen.delete(v)
      return `[${out.join(',')}]`
    }
    if (typeof v === 'object') {
      const proto = Object.getPrototypeOf(v)
      if (proto !== Object.prototype && proto !== null) {
        throw new Error('canon_unsupported_object_type:plain_object_only(DateやMap等は事前に文字列化)')
      }
      if (seen.has(v)) throw new Error('canon_circular_reference')
      seen.add(v)
      // 整数っぽいキーも含め、JSの整数キー昇順列挙に依存せずUTF-16文字列順へ明示ソート
      const keys = Object.keys(v).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      const parts = keys.map((k) => {
        if (!(k in v)) throw new Error('canon_missing_key')
        return `${JSON.stringify(k)}:${visit(v[k])}`
      })
      seen.delete(v)
      return `{${parts.join(',')}}`
    }
    throw new Error(`canon_unsupported_type:${typeof v}`)
  }
  return visit(value)
}

// digest対象に canonicalization version 自体を含めるため、エンベロープをシリアライズする
export function canonicalDigest(value) {
  const preimage = canonicalize({ canonicalization: CANON_VERSION, value })
  return createHash('sha256').update(preimage, 'utf8').digest('hex')
}

export function sha256Utf8(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}
export function sha256Bytes(buf) {
  return createHash('sha256').update(buf).digest('hex')
}
