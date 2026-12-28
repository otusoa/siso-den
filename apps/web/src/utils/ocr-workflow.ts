// Phase B の校訂ワークフロー判定（最新系列の初期選択・重複挿入防止・次の未確認所見への移動・根拠の既定文）
// 本文文字列の正規化やコードポイント変換は行わず、位置・判定のみを扱う純粋関数とする。

export type AltoSeriesMeta = { id: string, outputVersion: number, seq: number }

// URLで artifact が明示されていない場合に選ぶ系列。outputVersion が最も大きく、
// 同じ版内では seq（登録順）が最も大きい最新の ocr_alto を選ぶ（従来の先頭＝最古選択の解消）。
export function pickLatestAltoId(altos: AltoSeriesMeta[]): string | undefined {
  let latest: AltoSeriesMeta | undefined
  for (const alto of altos) {
    if (!latest || alto.outputVersion > latest.outputVersion
      || (alto.outputVersion === latest.outputVersion && alto.seq > latest.seq)) {
      latest = alto
    }
  }
  return latest?.id
}

export type InsertRecord = { candidate: string, start: number, end: number }

// 直前の挿入直後のカーソル位置（選択なし）に、同じ候補をもう一度挿入しようとしていないか。
// 挿入後にカーソルや選択範囲を動かした場合は呼び出し側で lastInsert を解除するため、誤検知しない。
export function isDuplicateInsertion(input: {
  start: number
  end: number
  candidate: string
  lastInsert: InsertRecord | null
}): boolean {
  if (input.start !== input.end || !input.lastInsert) return false
  return input.lastInsert.candidate === input.candidate && input.lastInsert.end === input.start
}

export type ReviewJudgmentValue = 'confirmed' | 'held' | 'dismissed'

// 判断そのものを事実として記述する既定文（原典との照合を行った等の未確認の事実は書かない）。
export const DEFAULT_REVIEW_EVIDENCE: Record<ReviewJudgmentValue, string> = {
  confirmed: 'AIの指摘を確認し、校訂の検討対象とする。',
  held: '現時点では判断を保留する。',
  dismissed: 'AIの指摘を今回の校訂では採用しない。',
}

// 研究者が根拠欄へ入力済みの文章があればそれを優先し、空欄のときだけ既定文を使う。
export function resolveReviewEvidence(judgment: ReviewJudgmentValue, evidence: string): string {
  return evidence.trim() ? evidence : DEFAULT_REVIEW_EVIDENCE[judgment]
}

export function findingIdentity(finding: { regionId: string, id: string }): string {
  return JSON.stringify([finding.regionId, finding.id])
}

// 現在の所見の次（末尾に達したら先頭へ折り返し）から最初の未確認所見を返す。
// 未確認所見が他にない場合は undefined を返し、現在位置を維持する。
export function nextUnreviewedFinding<T>(
  visible: T[],
  current: T | undefined,
  isUnreviewed: (item: T) => boolean,
  keyOf: (item: T) => string = (item) => findingIdentity(item as { regionId: string, id: string }),
): T | undefined {
  if (!visible.length) return undefined
  const currentKey = current ? keyOf(current) : undefined
  const foundIndex = visible.findIndex(item => keyOf(item) === currentKey)
  const currentIndex = foundIndex === -1 ? -1 : foundIndex
  // 自分以外の所見を後ろ方向（末尾の次は先頭）に1周して探す。自分自身しか未確認がなければ undefined。
  for (let step = 1; step < visible.length; step++) {
    const candidate = visible[(currentIndex + step) % visible.length]!
    if (isUnreviewed(candidate)) return candidate
  }
  if (currentIndex === -1 && isUnreviewed(visible[0]!)) return visible[0]
  return undefined
}
