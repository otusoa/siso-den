<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { EditorContent, useEditor } from '@tiptap/vue-3'
import { StarterKit } from '@tiptap/starter-kit'
import { closeHistory } from '@tiptap/pm/history'
import { TextSelection } from '@tiptap/pm/state'
import undoIcon from '@material-symbols/svg-400/outlined/undo.svg?url'
import redoIcon from '@material-symbols/svg-400/outlined/redo.svg?url'
import type { EditorialMark } from '@siso-den/shared'
import type { PmDoc } from '../../typesetting/model'
import { extractEditorialMarks, extractPlainText, extractRuns, textToProseMirror } from '../../typesetting/model'
import {
  RubyMark, TcyMark, WarichuMark,
  applyRubyMark, applyTcyMark, applyWarichuMark, clearTypesetMarks,
} from '../../typesetting/tiptap-extensions'
import type { MarkApplyResult } from '../../typesetting/tiptap-extensions'
import { buildNativeLineElements, paginateNativeLines } from '../../typesetting/native-render'
import { isDuplicateInsertion, type InsertRecord } from '../../utils/ocr-workflow'
import '@fontsource/noto-serif-jp/400.css'

// 親画面へは「正確な本文テキスト」と「組版注釈マーク」を分けて通知する（本文へルビ読みなどを混ぜない）
const props = defineProps<{
  text: string
  marks: EditorialMark[]
  canEdit: boolean
  saving: boolean
}>()
const emit = defineEmits<{
  'update:text': [value: string]
  'update:marks': [value: EditorialMark[]]
}>()

const rubyRt = ref('')
const rubyTarget = ref('')
const rubyInput = ref<HTMLInputElement>()
const rubySelection = ref<{ from: number; to: number }>()
const markMessage = ref('')
const hasTransferTarget = ref(false)
const lastInsert = ref<InsertRecord | null>(null)
const transferTargetLabel = ref('校訂欄で挿入位置のカーソルを置くか、置換する文字列を選んでください')
const graphemes = new Intl.Segmenter('ja', { granularity: 'grapheme' })
const markLabels = { ruby: 'ルビ', warichu: '割注', tcy: '縦中横' }
const editDirection = ref<'horizontal' | 'vertical'>('horizontal')
const previewDirection = ref<'vertical' | 'horizontal'>('vertical')
const previewMode = ref<'paged' | 'multicol'>('paged')
const previewFontSize = ref<14 | 16 | 18>(14)
const previewColumns = ref<4 | 6 | 8>(6)
const typesetPage = ref(1)
const previewAllPages = ref(false)
const pageHtmls = ref<string[]>([])
const paginationLossless = ref(true)
const measureHost = ref<HTMLElement>()
const previewOpen = ref(false)

const editor = useEditor({
  extensions: [
    // 段落とテキストだけに絞る（箇条書き・見出しを入れると段落区切り以外の改行対応が崩れるため）
    StarterKit.configure({
      heading: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
      blockquote: false,
      codeBlock: false,
      horizontalRule: false,
    }),
    RubyMark,
    WarichuMark,
    TcyMark,
  ],
  content: textToProseMirror(props.text, props.marks),
  editable: props.canEdit && !props.saving,
  editorProps: {
    attributes: {
      class: 'ocr-prosemirror',
      spellcheck: 'false',
      'aria-label': '校訂する本文',
      'aria-describedby': 'ocr-edit-help',
      'aria-multiline': 'true',
      role: 'textbox',
    },
  },
  onCreate({ editor: instance }) {
    emit('update:text', extractPlainText(instance.getJSON() as PmDoc))
    emit('update:marks', extractEditorialMarks(instance.getJSON() as PmDoc))
    void nextTick(recomputePages)
  },
  onUpdate({ editor: instance }) {
    closeRubyInput()
    // 手入力や取り消しなど本文が変わったら直前挿入の記録を破棄する（転記時はこの後で再設定する）
    lastInsert.value = null
    // AI-G8: 正規化・trim・改行変換なしでそのまま抽出する
    emit('update:text', extractPlainText(instance.getJSON() as PmDoc))
    emit('update:marks', extractEditorialMarks(instance.getJSON() as PmDoc))
  },
  onFocus({ editor: instance }) {
    hasTransferTarget.value = true
    updateTransferTargetLabel(instance.state.selection)
  },
  onSelectionUpdate({ editor: instance }) {
    const { from, to, empty } = instance.state.selection
    if (lastInsert.value && (from !== lastInsert.value.end || to !== lastInsert.value.end)) {
      lastInsert.value = null
    }
    updateTransferTargetLabel(instance.state.selection)
  },
  onTransaction() {
    void nextTick(recomputePages)
  },
})

watch([editor, () => props.canEdit, () => props.saving], ([instance, canEdit, saving]) => {
  instance?.setEditable(canEdit && !saving, false)
})

function runMarkAction(fn: (instance: NonNullable<typeof editor.value>) => MarkApplyResult) {
  if (!editor.value) return
  markMessage.value = fn(editor.value).message
}

function closeRubyInput() {
  rubySelection.value = undefined
  rubyTarget.value = ''
  rubyRt.value = ''
}

async function openRubyInput() {
  const instance = editor.value
  if (!instance) return
  const { from, to } = instance.state.selection
  if (from === to) {
    markMessage.value = '本文でルビを付ける文字を選択してください。'
    instance.commands.focus()
    return
  }
  rubySelection.value = { from, to }
  rubyTarget.value = instance.state.doc.textBetween(from, to, ' ')
  rubyRt.value = ''
  markMessage.value = ''
  await nextTick()
  rubyInput.value?.focus()
}

function submitRuby() {
  const instance = editor.value
  const selection = rubySelection.value
  if (!instance || !selection || !props.canEdit || props.saving) return
  if (!rubyRt.value.trim()) {
    markMessage.value = 'ルビの読みを入力してください。'
    rubyInput.value?.focus()
    return
  }
  instance.commands.setTextSelection(selection)
  const reading = rubyRt.value
  closeRubyInput()
  runMarkAction((current) => applyRubyMark(current, reading))
}

function cancelRuby() {
  const selection = rubySelection.value
  closeRubyInput()
  if (selection) editor.value?.chain().setTextSelection(selection).focus().run()
}

// 外部（履歴から読み込み・系列切替など）から本文とマークを読み込む公開メソッド
function updateTransferTargetLabel(selection: { empty: boolean }) {
  if (selection.empty) {
    transferTargetLabel.value = '転記先：カーソル位置への挿入（文字列は置き換えません）'
  } else {
    transferTargetLabel.value = '転記先：選択した文字列の置換（選択範囲だけを差し替えます）'
  }
}

function loadContent(text: string, marks: EditorialMark[]) {
  closeRubyInput()
  hasTransferTarget.value = false
  lastInsert.value = null
  transferTargetLabel.value = '校訂欄で挿入位置のカーソルを置くか、置換する文字列を選んでください'
  if (editor.value) {
    editor.value.commands.setContent(textToProseMirror(text, marks))
  }
  emit('update:text', text)
  void nextTick(recomputePages)
}
function focusEditor(atStart = true) {
  editor.value?.commands.focus(atStart ? 'start' : undefined)
}

function transferCandidate(candidate: string): { error: string } | { before: string; after: string; mode: 'insert' | 'replace' } {
  const instance = editor.value
  if (!instance || !props.canEdit || props.saving || !instance.isEditable) {
    return { error: '現在は校訂欄を編集できません。' }
  }
  if (!hasTransferTarget.value) return { error: '校訂欄で文字を選ぶか、挿入位置にカーソルを置いてください。' }
  if (rubySelection.value) return { error: 'ルビの入力を確定または取り消してから転記してください。' }

  const { doc, selection } = instance.state
  if (!(selection instanceof TextSelection) || selection.$from.depth !== 1 || selection.$to.depth !== 1) {
    return { error: '校訂欄の本文で転記範囲を選び直してください。' }
  }
  const json = doc.toJSON() as PmDoc
  const before = extractPlainText(json)
  const offset = (position: typeof selection.$from) => {
    const index = position.index(0)
    const prefix = extractPlainText({ type: 'doc', content: json.content?.slice(0, index) })
    return prefix.length + (index ? 1 : 0)
      + position.parent.textBetween(0, position.parentOffset, '', '\n').length
  }
  const start = offset(selection.$from)
  const end = offset(selection.$to)
  const boundaries = graphemes.segment(before)
  const isBoundary = (index: number) => index === before.length || boundaries.containing(index)?.index === index
  if (!isBoundary(start) || !isBoundary(end)) {
    return { error: '文字の途中が選ばれています。異体字セレクタなどを含む文字全体を選び直してください。' }
  }
  const conflicts = new Set(extractEditorialMarks(json)
    .filter(mark => mark.start < end && start < mark.end)
    .map(mark => markLabels[mark.type]))
  if (conflicts.size) {
    return { error: `${[...conflicts].join('・')}と重なっています。転記範囲を選び直すか、対象の注釈を解除してください。` }
  }
  if (!candidate.length || before.slice(start, end) === candidate) {
    return { error: '転記による本文の変更はありません。' }
  }
  // 挿入直後の同じカーソル位置へ同じ候補を連続で押し直す重複挿入を止める
  if (isDuplicateInsertion({ start, end, candidate, lastInsert: lastInsert.value })) {
    return { error: '直前に同じ候補をこの位置へ挿入しています。重複挿入を防ぐため中止しました。挿入先のカーソルを移動してから指定し直してください。' }
  }
  const mode: 'insert' | 'replace' = start === end ? 'insert' : 'replace'
  // HTMLとして解釈せず、生の改行を保持したマークなしのテキストを一度だけ挿入する。
  const transaction = instance.state.tr.replaceWith(selection.from, selection.to, instance.schema.text(candidate))
  const after = extractPlainText(transaction.doc.toJSON() as PmDoc)
  if (after !== before.slice(0, start) + candidate + before.slice(end)) {
    return { error: '選択範囲を正確に置き換えられません。本文で範囲を選び直してください。' }
  }
  transaction.setSelection(TextSelection.create(transaction.doc, selection.from + candidate.length))
  instance.view.dispatch(closeHistory(transaction))
  // 転記の直後の入力も同じ履歴項目に結合させない。
  instance.view.dispatch(closeHistory(instance.state.tr))
  // onUpdate / onSelectionUpdate の後で記録を設定する（挿入モードのみ直後の重複判定対象にする）
  lastInsert.value = mode === 'insert' ? { candidate, start, end: start + candidate.length } : null
  return { before, after, mode }
}

defineExpose({ loadContent, focusEditor, transferCandidate, transferTargetLabel })

const lineHtmls = computed(() => {
  const doc = editor.value?.getJSON() as PmDoc | undefined
  return buildNativeLineElements(doc ? extractRuns(doc) : [])
})
const allBodyHtml = computed(() => lineHtmls.value.join(''))

const previewPitch = computed(() => Math.round(previewFontSize.value * 1.95))
const pageInnerWidth = computed(() => previewColumns.value * previewPitch.value)
const pageInnerHeight = computed(() => previewFontSize.value * 20)
const pageOuterWidth = computed(() => pageInnerWidth.value + 32)
const pageOuterHeight = computed(() => pageInnerHeight.value + 32)
const visiblePageHtmls = computed(() => {
  if (previewAllPages.value) return pageHtmls.value
  const current = pageHtmls.value[typesetPage.value - 1]
  return current !== undefined ? [current] : ['']
})
const pageStyle = computed(() => ({
  width: `${pageOuterWidth.value}px`,
  height: `${pageOuterHeight.value}px`,
  fontSize: `${previewFontSize.value}px`,
}))

function recomputePages() {
  const host = measureHost.value
  if (!previewOpen.value || !host || !editor.value) return
  // onTransaction 経由で最新のエディタ内容からも測り直す
  const latestLines = buildNativeLineElements(extractRuns(editor.value.getJSON() as PmDoc))
  host.style.writingMode = previewDirection.value === 'vertical' ? 'vertical-rl' : 'horizontal-tb'
  host.style.fontSize = `${previewFontSize.value}px`
  host.style.lineHeight = '1.95'
  host.style.lineBreak = 'strict'
  host.style.width = `${previewDirection.value === 'vertical' ? pageInnerWidth.value : pageOuterWidth.value}px`
  host.style.height = `${previewDirection.value === 'vertical' ? pageOuterHeight.value : pageInnerHeight.value}px`
  const result = paginateNativeLines(
    latestLines,
    host,
    previewDirection.value === 'vertical' ? pageInnerWidth.value : pageInnerHeight.value,
    previewDirection.value === 'vertical',
  )
  pageHtmls.value = result.pages
  paginationLossless.value = result.lossless
  if (typesetPage.value > pageHtmls.value.length) typesetPage.value = 1
}

watch([lineHtmls, previewDirection, previewFontSize, previewColumns], () => {
  typesetPage.value = 1
  void nextTick(recomputePages)
}, { flush: 'post' })

watch(previewOpen, recomputePages, { flush: 'post' })
</script>

<template>
  <div class="ocr-typeset-editor">
    <div class="editor-heading flex items-center justify-between flex-wrap gap-2">
      <h3 class="editor-label">編集欄</h3>
      <button type="button" :aria-pressed="editDirection === 'vertical'" @click="editDirection = editDirection === 'vertical' ? 'horizontal' : 'vertical'">
        {{ editDirection === 'vertical' ? '横書きで編集' : '縦書きで編集' }}
      </button>
    </div>
    <div v-if="canEdit" class="editor-toolbar" role="group" aria-label="本文の編集と組版">
      <button class="icon-button" type="button" aria-label="元に戻す" title="元に戻す" :disabled="saving || !editor?.can().undo()" @click="editor?.chain().focus().undo().run()"><img :src="undoIcon" alt=""></button>
      <button class="icon-button" type="button" aria-label="やり直す" title="やり直す" :disabled="saving || !editor?.can().redo()" @click="editor?.chain().focus().redo().run()"><img :src="redoIcon" alt=""></button>
      <button type="button" class="ruby-apply" :disabled="saving" :aria-expanded="Boolean(rubySelection)" data-testid="mark-ruby" @mousedown.prevent @click="openRubyInput">ルビ</button>
      <button type="button" :disabled="saving" data-testid="mark-warichu" @click="runMarkAction(applyWarichuMark)">割注</button>
      <button type="button" :disabled="saving" data-testid="mark-tcy" @click="runMarkAction(applyTcyMark)">縦中横</button>
      <button type="button" :disabled="saving" @click="runMarkAction(clearTypesetMarks)">注釈解除</button>
    </div>
    <form v-if="canEdit && rubySelection" class="ruby-controls" aria-label="ルビを付ける" @submit.prevent="submitRuby">
      <label for="ocr-ruby-reading" class="ruby-target">「{{ rubyTarget }}」の読み</label>
      <input id="ocr-ruby-reading" ref="rubyInput" v-model="rubyRt" type="text" class="ruby-input" placeholder="例 かみ" :disabled="saving" @keydown.esc.stop.prevent="cancelRuby">
      <button type="submit" class="ruby-apply" :disabled="saving">付ける</button>
      <button type="button" @click="cancelRuby">キャンセル</button>
    </form>
    <div class="editor-frame" :class="{ vertical: editDirection === 'vertical' }">
      <EditorContent :editor="editor" class="ocr-editor-content" />
    </div>

    <p id="ocr-edit-help" class="mark-help" v-if="canEdit">本文の文字を選んで「ルビ」を押し、読みを入力して Enter で付けます。</p>
    <p id="ocr-edit-help" class="mark-help" v-else>閲覧専用です。</p>
    <p v-if="markMessage" class="mark-status" role="status">{{ markMessage }}</p>
    <slot name="actions" />

    <details class="typeset-preview ocr-typeset" @toggle="previewOpen = ($event.currentTarget as HTMLDetailsElement).open">
      <summary>組版プレビュー</summary>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="muted">{{ typesetPage }} / {{ pageHtmls.length }}ページ</span>
      </div>
      <div class="preview-controls flex flex-wrap items-center gap-2 mb-2">
        <button type="button" :aria-pressed="previewDirection === 'vertical'" @click="previewDirection = 'vertical'">縦書き</button>
        <button type="button" :aria-pressed="previewDirection === 'horizontal'" @click="previewDirection = 'horizontal'">横書き</button>
        <button type="button" :aria-pressed="previewMode === 'paged'" @click="previewMode = 'paged'">ページ組</button>
        <button type="button" :aria-pressed="previewMode === 'multicol'" @click="previewMode = 'multicol'">多段組</button>
        <label>文字サイズ
          <select v-model.number="previewFontSize">
            <option :value="14">14px</option>
            <option :value="16">16px</option>
            <option :value="18">18px</option>
          </select>
        </label>
        <label>列数の目安
          <select v-model.number="previewColumns">
            <option :value="4">4列</option>
            <option :value="6">6列</option>
            <option :value="8">8列</option>
          </select>
        </label>
        <template v-if="previewMode === 'paged'">
          <button type="button" :disabled="typesetPage <= 1" @click="typesetPage--">前のページ</button>
          <button type="button" :disabled="typesetPage >= pageHtmls.length" @click="typesetPage++">次のページ</button>
          <button type="button" :aria-pressed="previewAllPages" @click="previewAllPages = !previewAllPages">{{ previewAllPages ? '1ページずつ見る' : '全ページ並べる' }}</button>
        </template>
      </div>
      <div v-if="previewMode === 'paged'" class="paged-stage" data-testid="ocr-paged-stage" role="region" aria-label="組版プレビューのページ" tabindex="0">
        <div
          v-for="(html, index) in visiblePageHtmls"
          :key="index"
          class="native-page"
          :class="{ vertical: previewDirection === 'vertical' }"
          :style="pageStyle"
          v-html="html"
        />
      </div>
      <div
        v-else
        class="multicol-native"
        :class="{ vertical: previewDirection === 'vertical' }"
        :style="{ fontSize: `${previewFontSize}px` }"
        v-html="allBodyHtml"
      />
      <p v-if="!paginationLossless" class="muted preview-note">プレビューのページ分割に欠落がないか確認してください。</p>
      <div ref="measureHost" class="native-page typeset-measure-host" aria-hidden="true" />
    </details>
  </div>
</template>

<style scoped>
.editor-label { font-size: 1.1rem; font-weight: 700; margin: 0; }
.editor-heading { min-height: 2rem; margin-bottom: 0.35rem; }
.editor-toolbar, .ruby-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 0.25rem; }
.editor-toolbar { margin-bottom: 0.35rem; }
.ocr-typeset-editor button:not(.save-primary) { min-height: 2rem; padding: 0.2rem 0.45rem; font-size: 0.85rem; }
.ruby-controls { max-width: 100%; margin: 0 0 0.35rem; padding: 0.35rem; border-radius: 0.45rem; background: #f2e8d8; }
.ruby-controls label { font-size: 0.85rem; font-weight: 700; }
.ruby-target { max-width: 100%; overflow-wrap: anywhere; }
.ocr-typeset-editor .ruby-apply { background: #654629; border-color: #654629; color: #fff; }
.editor-toolbar .icon-button { display: inline-grid; place-items: center; width: 2rem; padding: 0; }
.icon-button img { width: 1.15rem; height: 1.15rem; }
.typeset-preview summary { cursor: pointer; font-weight: 600; padding-block: 0.35rem; }
.ruby-input {
  box-sizing: border-box;
  min-height: 2rem;
  width: 5rem;
  max-width: 100%;
  padding: 0.2rem 0.4rem;
  border: 1px solid var(--control-border);
  border-radius: 0.5rem;
  background: var(--surface);
  color: var(--ink);
}
.mark-help { font-size: 0.88rem; margin-block: 0.4rem; }
.mark-status { margin: 0 0 0.4rem; font-size: 0.92rem; font-weight: 700; }
.editor-frame {
  border: 1px solid var(--control-border);
  border-radius: 0.5rem;
  background: var(--surface);
  box-sizing: border-box;
  height: var(--ocr-pane-height, 26rem);
  overflow: auto;
}
.editor-frame:focus-within { outline: 2px solid var(--ink); outline-offset: 2px; }
.editor-frame.vertical { overflow-x: auto; }
.ocr-editor-content { min-height: 100%; }
.ocr-editor-content :deep(.ocr-prosemirror) {
  box-sizing: border-box;
  min-height: calc(var(--ocr-pane-height, 26rem) - 2px);
  padding: 0.85rem;
  outline: none;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  margin: 0;
  font-family: "Noto Serif JP", var(--reading-font);
  font-size: 1.05rem;
  line-height: 1.85;
}
.editor-frame.vertical .ocr-editor-content :deep(.ocr-prosemirror) {
  writing-mode: vertical-rl;
  height: calc(var(--ocr-pane-height, 26rem) - 2px);
  width: max-content;
  min-width: 100%;
}
.ocr-editor-content :deep(.siso-ruby rt) { font-size: 0.58em; line-height: 1.2; }
.ocr-editor-content :deep(.siso-ruby-base) { background: #f2e8d8; border-radius: 0.15em; }
.ocr-editor-content :deep(.siso-warichu) { border-bottom: 1px dashed var(--ink); }
.ocr-editor-content :deep(.siso-tcy) { text-decoration: underline; text-underline-offset: 0.2em; }

.typeset-preview { margin-top: 1.2rem; }
.native-page {
  box-sizing: border-box;
  padding: 16px;
  border: 1px solid var(--rule);
  border-radius: 0.5rem;
  background: #fffefa;
  font-family: "Noto Serif JP", var(--reading-font);
  line-height: 1.95;
}
.native-page.vertical {
  writing-mode: vertical-rl;
  line-break: strict;
  text-spacing-trim: trim-start;
  overflow: hidden;
}
.paged-stage { display: flex; flex-wrap: wrap; gap: 0.75rem; overflow-x: auto; }
.paged-stage > .native-page { flex: 0 0 auto; margin-inline: auto; }
.multicol-native {
  padding: 0.85rem;
  border: 1px solid var(--rule);
  border-radius: 0.5rem;
  background: #fffefa;
  line-height: 1.95;
  column-gap: 1.5rem;
  column-width: 3.5rem;
  font-family: "Noto Serif JP", var(--reading-font);
}
.multicol-native.vertical { writing-mode: vertical-rl; height: 28rem; line-break: strict; text-spacing-trim: trim-start; }
.preview-note { font-size: 0.85rem; margin-top: 0.4rem; }
.typeset-measure-host {
  position: fixed;
  left: -9999px;
  top: 0;
  box-sizing: content-box;
  padding: 0;
  visibility: hidden;
  overflow: hidden;
  pointer-events: none;
  border: 0;
}
</style>

<!-- v-html で入る .ts-* の器のCSS（コンポーネントの .ocr-typeset 配下のみに限定） -->
<style>
.ocr-typeset .ts-line { margin: 0; }
.ocr-typeset .ts-ruby rt { font-size: 0.58em; line-height: 1.2; }
.ocr-typeset .ts-tcy { text-combine-upright: all; }
.ocr-typeset .ts-warichu {
  display: inline-flex;
  flex-direction: row-reverse;
  align-items: center;
  writing-mode: horizontal-tb;
  font-size: 0.5em;
  line-height: 1.15;
  letter-spacing: 0;
  vertical-align: middle;
  column-gap: 0.15em;
  margin: 0 0.08em;
}
.ocr-typeset .ts-wcol {
  display: block;
  writing-mode: vertical-rl;
  white-space: nowrap;
  text-align: center;
}
</style>
