import type { EditorialMark } from '@siso-den/shared'

// ProseMirror / Tiptap の最小限のJSON表現（改行や異体字を正規化せずそのまま扱う）
export interface PmMark {
  type: string
  attrs?: Record<string, unknown>
}
export interface PmNode {
  type: string
  text?: string
  attrs?: Record<string, unknown>
  marks?: PmMark[]
  content?: PmNode[]
}
export type PmDoc = PmNode

export interface RubyAttrs {
  rt: string
  source: 'original' | 'editor' | 'ai'
}

export interface InlineRun {
  text: string
  ruby: RubyAttrs | null
  warichu: boolean
  tcy: boolean
}

// AI-G8: NFC等の正規化・改行コード変換・trimを一切行わない文字列抽出。
// トップレベルのブロック間だけ改行 '\n' を挟む（textToProseMirror は1段落内に生の改行を保持するため完全往復する）。
export function extractPlainText(doc: PmDoc): string {
  const blocks = doc.type === 'paragraph' ? [doc] : (doc.content ?? [])
  return blocks.map((block) => collectText(block)).join('\n')
}

function collectText(node: PmNode): string {
  if (node.type === 'text') return node.text ?? ''
  if (node.type === 'hardBreak') return '\n'
  return (node.content ?? []).map((child) => collectText(child)).join('')
}

// 本文テキスト（正確なUTF-8文字列）にマークの [start, end) を重ねて ProseMirror JSON を組み立てる。
// 1つの paragraph 内の text ノードに生の改行（CRLF・LF）を分割せず保持するため、extractPlainText で元文字列と一致する。
export function textToProseMirror(text: string, marks: EditorialMark[] = []): PmDoc {
  const boundaries = new Set<number>([0, text.length])
  for (const m of marks) {
    if (m.end <= m.start || m.end < 0 || m.start > text.length) continue
    boundaries.add(Math.max(0, Math.min(text.length, m.start)))
    boundaries.add(Math.max(0, Math.min(text.length, m.end)))
  }
  const sorted = [...boundaries].sort((a, b) => a - b)
  const children: PmNode[] = []
  for (let i = 0; i < sorted.length - 1; i++) {
    const start = sorted[i]!
    const end = sorted[i + 1]!
    if (end <= start) continue
    const slice = text.slice(start, end)
    const nodeMarks: PmMark[] = []
    for (const m of marks) {
      if (m.start > start || m.end < end || m.end <= m.start) continue
      if (m.type === 'ruby' && m.rt) {
        nodeMarks.push({ type: 'ruby', attrs: { rt: m.rt, source: 'editor' } })
      } else if (m.type === 'warichu') {
        nodeMarks.push({ type: 'warichu', attrs: {} })
      } else if (m.type === 'tcy') {
        nodeMarks.push({ type: 'tcy', attrs: {} })
      }
    }
    children.push(nodeMarks.length ? { type: 'text', text: slice, marks: nodeMarks } : { type: 'text', text: slice })
  }
  return { type: 'doc', content: [{ type: 'paragraph', content: children }] }
}

// ProseMirror JSON から、extractPlainText の座標系（UTF-16コードユニット位置）のマーク範囲を取り出す。
// 隣接する同じマークは1区間にまとめる（保存・再読み込みで区間が割れ続けないようにするため）。
export function extractEditorialMarks(doc: PmDoc): EditorialMark[] {
  const buckets: Record<EditorialMark['type'], EditorialMark[]> = { ruby: [], warichu: [], tcy: [] }
  const pushMark = (type: EditorialMark['type'], start: number, end: number, rt?: string) => {
    if (end <= start) return
    const list = buckets[type]
    const last = list[list.length - 1]
    if (last && last.end === start && last.rt === rt) {
      last.end = end
    } else {
      list.push(rt !== undefined ? { type, start, end, rt } : { type, start, end })
    }
  }
  const visitInline = (node: PmNode, offsetRef: { pos: number }): void => {
    if (node.type === 'text') {
      const len = (node.text ?? '').length
      const end = offsetRef.pos + len
      const ms = node.marks ?? []
      for (const type of ['ruby', 'warichu', 'tcy'] as const) {
        const found = ms.find((m) => m.type === type)
        if (found) {
          const rt = type === 'ruby' ? String(found.attrs?.rt ?? '') : undefined
          pushMark(type, offsetRef.pos, end, rt)
        }
      }
      offsetRef.pos = end
      return
    }
    if (node.type === 'hardBreak') {
      offsetRef.pos += 1
      return
    }
    for (const child of node.content ?? []) visitInline(child, offsetRef)
  }

  const blocks = doc.type === 'paragraph' ? [doc] : (doc.content ?? [])
  const offsetRef = { pos: 0 }
  blocks.forEach((block, index) => {
    // ブロック内のマークを push した後に区切り改行分を進める
    visitInline(block, offsetRef)
    if (index < blocks.length - 1) offsetRef.pos += 1
  })
  const out = [...buckets.ruby, ...buckets.warichu, ...buckets.tcy]
  return out.sort((a, b) => a.start - b.start || a.type.localeCompare(b.type))
}

// 組版HTML生成用のインライン列（マーク単位の run）
export function extractRuns(doc: PmDoc): InlineRun[] {
  const runs: InlineRun[] = []
  const visit = (node: PmNode) => {
    if (node.type === 'text') {
      const marks = node.marks ?? []
      const rubyMark = marks.find((m) => m.type === 'ruby')
      const run: InlineRun = {
        text: node.text ?? '',
        ruby: rubyMark
          ? {
              rt: String(rubyMark.attrs?.rt ?? ''),
              source: (rubyMark.attrs?.source as RubyAttrs['source']) ?? 'editor',
            }
          : null,
        warichu: marks.some((m) => m.type === 'warichu'),
        tcy: marks.some((m) => m.type === 'tcy'),
      }
      const last = runs[runs.length - 1]
      if (last && last.ruby?.rt === run.ruby?.rt && last.ruby?.source === run.ruby?.source
        && last.warichu === run.warichu && last.tcy === run.tcy) {
        last.text += run.text
      } else {
        runs.push(run)
      }
      return
    }
    if (node.type === 'hardBreak') {
      runs.push({ text: '\n', ruby: null, warichu: false, tcy: false })
      return
    }
    for (const child of node.content ?? []) visit(child)
  }
  for (const child of doc.content ?? []) visit(child)
  return runs.filter((r) => r.text.length > 0)
}

export interface RunLine {
  runs: InlineRun[]
  separatorAfter: string
}
export function runsToLines(runs: InlineRun[]): RunLine[] {
  const lines: RunLine[] = [{ runs: [], separatorAfter: '' }]
  for (const run of runs) {
    const parts = run.text.split(/(\r\n|\n)/)
    for (const part of parts) {
      if (!part) continue
      if (part === '\r\n' || part === '\n') {
        lines[lines.length - 1]!.separatorAfter = part
        lines.push({ runs: [], separatorAfter: '' })
      } else {
        lines[lines.length - 1]!.runs.push({ ...run, text: part })
      }
    }
  }
  return lines
}

const segmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' })
export function countGraphemes(text: string): number {
  return Array.from(segmenter.segment(text)).length
}
