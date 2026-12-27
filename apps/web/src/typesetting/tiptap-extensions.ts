import { Mark, mergeAttributes } from '@tiptap/core'
import type { Editor } from '@tiptap/core'
import { countGraphemes } from './model'

// ルビ: 親文字と読み（rt）と出典（source）をマーク属性として保持。正本の本文テキストには読みを混ぜない。
export const RubyMark = Mark.create({
  name: 'ruby',
  priority: 1000,
  addAttributes() {
    return {
      rt: { default: '' },
      source: { default: 'editor' },
    }
  },
  parseHTML() {
    return [{ tag: 'ruby[data-siso-ruby]', getAttrs: (el) => ({ rt: el.querySelector('rt')?.textContent ?? '', source: el.getAttribute('data-source') || 'editor' }) }]
  },
  renderHTML({ HTMLAttributes }) {
    const attrs = mergeAttributes(HTMLAttributes, {
      'data-siso-ruby': 'true',
      'data-source': String(HTMLAttributes.source ?? 'editor'),
      class: 'siso-ruby',
    })
    return ['ruby', attrs, ['span', { class: 'siso-ruby-base' }, 0], ['rt', {}, String(HTMLAttributes.rt ?? '')]]
  },
})

// 割注: 選択範囲にマークを付け、組版の見た目はブラウザ標準プレビュー側の器で表現する
export const WarichuMark = Mark.create({
  name: 'warichu',
  priority: 900,
  addAttributes() {
    return { kind: { default: 'note' } }
  },
  parseHTML() {
    return [{ tag: 'span[data-siso-warichu]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-siso-warichu': 'true', class: 'siso-warichu' }), 0]
  },
})

// 縦中横: 書記素単位で「2文字まで」の制約を課す
export const TcyMark = Mark.create({
  name: 'tcy',
  priority: 800,
  parseHTML() {
    return [{ tag: 'span[data-siso-tcy]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-siso-tcy': 'true', class: 'siso-tcy' }), 0]
  },
})

export interface MarkApplyResult {
  applied: boolean
  message: string
}

export function applyTcyMark(editor: Editor): MarkApplyResult {
  const { from, to } = editor.state.selection
  if (from === to) return { applied: false, message: '縦中横にする数字などを選択してください' }
  const selected = editor.state.doc.textBetween(from, to, '', '')
  const count = countGraphemes(selected)
  if (count > 2) {
    return { applied: false, message: `縦中横は2文字までのため付けませんでした（選択中: ${count}文字）` }
  }
  const ok = editor.chain().focus().setMark('tcy').run()
  return { applied: ok, message: ok ? `縦中横にしました（「${selected}」）` : '縦中横の設定に失敗しました' }
}

export function applyRubyMark(editor: Editor, rt: string): MarkApplyResult {
  const { from, to } = editor.state.selection
  if (from === to) return { applied: false, message: 'ルビを付ける親文字を選択してください' }
  if (!rt.trim()) return { applied: false, message: '読み（ルビ）を入力してください' }
  const ok = editor.chain().focus().setMark('ruby', { rt, source: 'editor' }).run()
  return { applied: ok, message: ok ? 'ルビを付けました' : 'ルビの付与に失敗しました' }
}

export function applyWarichuMark(editor: Editor): MarkApplyResult {
  const { from, to } = editor.state.selection
  if (from === to) return { applied: false, message: '割注にする文字列を選択してください' }
  const ok = editor.chain().focus().toggleMark('warichu').run()
  return { applied: ok, message: ok ? '割注の付与／解除を切り替えました' : '割注の操作に失敗しました' }
}

export function clearTypesetMarks(editor: Editor): MarkApplyResult {
  const { from, to } = editor.state.selection
  if (from === to) return { applied: false, message: '解除する範囲を選択してください' }
  const ok = editor.chain().focus().unsetMark('ruby').unsetMark('warichu').unsetMark('tcy').run()
  return { applied: ok, message: ok ? '選択範囲のルビ・割注・縦中横を外しました' : '解除に失敗しました' }
}
