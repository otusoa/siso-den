<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { EditorContent, useEditor } from '@tiptap/vue-3'
import { StarterKit } from '@tiptap/starter-kit'
import type { EditorialMark } from '@siso-den/shared'
import type { PmDoc } from '../../typesetting/model'
import { extractEditorialMarks, extractPlainText, extractRuns, textToProseMirror } from '../../typesetting/model'
import {
  RubyMark, TcyMark, WarichuMark,
  applyRubyMark, applyTcyMark, applyWarichuMark, clearTypesetMarks,
} from '../../typesetting/tiptap-extensions'
import type { MarkApplyResult } from '../../typesetting/tiptap-extensions'
import { buildNativeLineElements, paginateNativeLines } from '../../typesetting/native-render'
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
const markMessage = ref('')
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
const imeEventCount = ref(0)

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
  editorProps: {
    attributes: {
      class: 'ocr-prosemirror',
      spellcheck: 'false',
      'aria-label': '校訂する本文',
    },
  },
  onCreate({ editor: instance }) {
    emit('update:text', extractPlainText(instance.getJSON() as PmDoc))
    emit('update:marks', extractEditorialMarks(instance.getJSON() as PmDoc))
    void nextTick(recomputePages)
  },
  onUpdate({ editor: instance }) {
    // AI-G8: 正規化・trim・改行変換なしでそのまま抽出する
    emit('update:text', extractPlainText(instance.getJSON() as PmDoc))
    emit('update:marks', extractEditorialMarks(instance.getJSON() as PmDoc))
  },
  onTransaction() {
    void nextTick(recomputePages)
  },
})

function runMarkAction(fn: (instance: NonNullable<typeof editor.value>) => MarkApplyResult) {
  if (!editor.value) return
  markMessage.value = fn(editor.value).message
}

// 外部（履歴から読み込み・系列切替など）から本文とマークを読み込む公開メソッド
function loadContent(text: string, marks: EditorialMark[]) {
  if (editor.value) {
    editor.value.commands.setContent(textToProseMirror(text, marks))
  }
  emit('update:text', text)
  void nextTick(recomputePages)
}
defineExpose({ loadContent })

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
  if (!host || !editor.value) return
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
</script>

<template>
  <div class="ocr-typeset-editor">
    <div class="flex items-center justify-between flex-wrap gap-2 mb-2">
      <span class="editor-label">校訂する本文（改行や古い字はそのまま保存されます）</span>
      <span class="muted ime-note">IME変換の観測: {{ imeEventCount }}回（手動確認待ち）</span>
    </div>

    <div class="editor-toolbar flex flex-wrap items-center gap-2" role="group" aria-label="組版マークの操作">
      <input v-model="rubyRt" type="text" class="ruby-input" placeholder="ルビの読み（例: かみ）" aria-label="ルビの読み">
      <button type="button" :disabled="!canEdit || saving" data-testid="mark-ruby" @click="runMarkAction((e) => applyRubyMark(e, rubyRt))">ルビ</button>
      <button type="button" :disabled="!canEdit || saving" data-testid="mark-warichu" @click="runMarkAction(applyWarichuMark)">割注</button>
      <button type="button" :disabled="!canEdit || saving" data-testid="mark-tcy" @click="runMarkAction(applyTcyMark)">縦中横（2文字まで）</button>
      <button type="button" :disabled="!canEdit || saving" @click="runMarkAction(clearTypesetMarks)">マーク解除</button>
      <button type="button" :disabled="!canEdit || saving" @click="editor?.chain().focus().undo().run()">元に戻す</button>
      <button type="button" :disabled="!canEdit || saving" @click="editor?.chain().focus().redo().run()">やり直す</button>
      <button type="button" :aria-pressed="editDirection === 'vertical'" @click="editDirection = editDirection === 'vertical' ? 'horizontal' : 'vertical'">
        {{ editDirection === 'vertical' ? '編集欄を横書きに' : '編集欄を縦書きに' }}
      </button>
    </div>
    <p class="muted mark-help">文字を選んでルビ・割注・縦中横を付けられます。本文テキストには読みを混ぜず、ルビ等は注釈マークとして本文と一緒に保存・再読み込みされます。編集は横書き（または切替で縦書き）、見た目の最終組版は下のプレビューで確認してください。</p>
    <p v-if="markMessage" class="mark-status" role="status">{{ markMessage }}</p>

    <div class="editor-frame" :class="{ vertical: editDirection === 'vertical' }" @compositionstart="imeEventCount++" @compositionend="imeEventCount++">
      <EditorContent :editor="editor" class="ocr-editor-content" />
    </div>

    <section class="typeset-preview ocr-typeset" aria-label="組版プレビュー">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="pane-sub">組版プレビュー（ブラウザ標準の縦組み・割注・縦中横）</h3>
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
      <div v-if="previewMode === 'paged'" class="paged-stage" data-testid="ocr-paged-stage">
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
      <p class="muted preview-note">文字の配置・禁則・約物はブラウザ標準に任せ、ページ分割は非表示コンテナでの列幅計測で行います（振り分け前後の一致: {{ paginationLossless ? '欠落なし' : '要確認' }}）。</p>
      <div ref="measureHost" class="native-page typeset-measure-host" aria-hidden="true" />
    </section>
  </div>
</template>

<style scoped>
.editor-label { font-weight: 700; }
.ruby-input {
  min-height: 2.75rem;
  width: 13rem;
  max-width: 100%;
  padding: 0.25rem 0.6rem;
  border: 1px solid var(--control-border);
  border-radius: 0.5rem;
  background: var(--surface);
  color: var(--ink);
}
.mark-help { font-size: 0.88rem; margin-block: 0.4rem; }
.mark-status { margin: 0 0 0.4rem; font-size: 0.92rem; font-weight: 700; }
.ime-note { font-size: 0.8rem; }
.editor-frame {
  border: 1px solid var(--control-border);
  border-radius: 0.5rem;
  background: var(--surface);
  max-height: 26rem;
  overflow: auto;
}
.editor-frame.vertical { max-height: none; overflow-x: auto; }
.ocr-editor-content :deep(.ocr-prosemirror) {
  min-height: 14rem;
  padding: 0.85rem;
  outline: none;
  white-space: pre-wrap;
  font-family: "Noto Serif JP", var(--reading-font);
  font-size: 15px;
  line-height: 1.85;
}
.editor-frame.vertical .ocr-editor-content :deep(.ocr-prosemirror) {
  writing-mode: vertical-rl;
  height: 22rem;
  min-height: 22rem;
  width: max-content;
  min-width: 100%;
}
.ocr-editor-content :deep(.siso-ruby rt) { font-size: 0.58em; line-height: 1.2; }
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
.paged-stage { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.75rem; }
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
