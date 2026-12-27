import { diffArrays } from 'diff'

export interface GraphemeDiffPart {
  type: 'same' | 'add' | 'remove'
  text: string
}

const segmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' })
function toGraphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (s) => s.segment)
}

/**
 * 差分は表示時に計算するだけで保存正本にはしない（DB-I REV-08）。
 * サロゲートペアや IVS（異体字セレクタ）を中途半端に切らないよう、Intl.Segmenter の書記素配列どうしを比較する。
 */
export function computeGraphemeDiff(before: string, after: string): GraphemeDiffPart[] {
  const changes = diffArrays(toGraphemes(before), toGraphemes(after))
  const parts: GraphemeDiffPart[] = []
  for (const change of changes) {
    const text = change.value.join('')
    if (!text) continue
    const type: GraphemeDiffPart['type'] = change.added ? 'add' : change.removed ? 'remove' : 'same'
    const last = parts[parts.length - 1]
    if (last && last.type === type) last.text += text
    else parts.push({ type, text })
  }
  return parts
}
