import type { InlineRun } from './model.ts'
import { runsToLines } from './model.ts'

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ESC[ch] ?? ch)
}

/**
 * ブラウザ標準DOM/CSS組版向けのHTML生成。文字の位置・折り返し・禁則・ルビ・約物はブラウザに任せ、
 * 標準に無い「器」（割注の2列小字・縦中横対象のspan）だけを最小限補う。
 * 返す1要素が1つの <p class="ts-line"> で、ページ分割はこの <p> 単位で行う（文中で段落を割らない）。
 */
export function buildNativeLineElements(runs: InlineRun[]): string[] {
  return runsToLines(runs).map((line) => {
    const inner = line.runs.map((run) => renderInline(run)).join('')
    return `<p class="ts-line">${inner || '<br>'}</p>`
  })
}

export function buildNativeHtml(runs: InlineRun[]): string {
  return buildNativeLineElements(runs).join('')
}

function renderInline(run: InlineRun): string {
  const content = escapeHtml(run.text)
  if (run.ruby) {
    return `<ruby class="ts-ruby">${content}<rt>${escapeHtml(run.ruby.rt)}</rt></ruby>`
  }
  if (run.tcy) {
    return `<span class="ts-tcy">${content}</span>`
  }
  if (run.warichu) {
    // 両端の括弧は組の中では表示上だけ外し、中身を前半・後半に分ける（保持データ・プレーンテキストは不変）
    const inner = run.text.startsWith('（') && run.text.endsWith('）') ? run.text.slice(1, -1) : run.text
    const chars = [...inner]
    const mid = Math.max(1, Math.ceil(chars.length / 2))
    const first = escapeHtml(chars.slice(0, mid).join(''))
    const second = escapeHtml(chars.slice(mid).join(''))
    // 外側は横書き flex の逆順で前半を右・後半を左に確実に並べ、各列の中だけを縦書きにする
    return `<span class="ts-warichu" aria-label="${escapeHtml(run.text)}"><span class="ts-wcol">${first}</span><span class="ts-wcol">${second}</span></span>`
  }
  return content
}

export interface PageSplitResult {
  pages: string[]
  lineCount: number
  lossless: boolean
}

/**
 * ブラウザのDOM計測で、同じCSS条件の非表示コンテナに入れた各 <p> の列方向寸法を測り、
 * <p> を1つも分割せずページ枠の予算に収まる数だけ順番に振り分ける。
 * 前後のHTML（outerHTML連結）が完全一致するかを検証して返す。
 */
export function paginateNativeLines(
  lineHtmls: string[],
  host: HTMLElement,
  budget: number,
  vertical: boolean,
): PageSplitResult {
  const joinedSource = lineHtmls.join('')
  host.innerHTML = joinedSource
  const paras = Array.from(host.querySelectorAll<HTMLElement>('.ts-line'))
  const groups: string[][] = []
  let current: string[] = []
  let used = 0
  for (let i = 0; i < paras.length; i++) {
    const rect = paras[i]!.getBoundingClientRect()
    // 縦書きでは1つの <p>（折り返し後の段落塊）が占める横方向の幅、横書きでは縦方向の高さを1列分の送り量とみなす
    const size = vertical ? rect.width : rect.height
    if (current.length > 0 && used + size > budget + 0.5) {
      groups.push(current)
      current = []
      used = 0
    }
    current.push(paras[i]!.outerHTML)
    used += size
  }
  if (current.length || !groups.length) groups.push(current)
  const pages = groups.map((g) => g.join(''))
  const joinedGrouped = pages.join('')
  return {
    pages,
    lineCount: paras.length,
    lossless: joinedGrouped === joinedSource && joinedSource === lineHtmls.join(''),
  }
}
