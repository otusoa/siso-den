<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { ofetch } from 'ofetch'
import type { RunDto } from '@siso-den/shared'

const { sourceId } = defineProps<{ sourceId: number }>()
const endpoint = `/api/sources/${sourceId}/translations`
type Edition = { id: string; draftVersion: number; adoptedVersion: number | null }
type Translation = {
  sourceText: string
  translation: string
  notes: string[]
  uncertainties: string[]
  interpretationCautions: string[]
  reference: { version: number; mode: 'draft' | 'adopted'; paragraph: number; artifactId: string; inputHash: string; model: string; promptVersion: string }
  provenance: { runId: string; attemptId: string; generatedAt: string }
}
type Item = { run: RunDto; artifactId: string | null; result: Translation | null }

const editions = ref<Edition[]>([])
const history = ref<Item[]>([])
const paragraphs = ref<string[]>([])
const editionId = ref('')
const draft = ref(false)
const paragraph = ref(0)
const open = ref(false)
const enabled = ref(false)
const submitting = ref(false)
const pendingRunId = ref('')
const refreshing = ref(false)
const loadingInput = ref(false)
const error = ref('')
const controller = new AbortController()

const statusLabels: Record<RunDto['status'], string> = {
  pending: '待機中', running: '実行中', awaiting_review: '確認待ち',
  succeeded: '完了', failed: '失敗', unknown: '結果不明', cancelled: '取消済み',
}

async function refresh() {
  if (refreshing.value) return
  refreshing.value = true
  try {
    const data = await ofetch<{ editions: Edition[]; history: Item[]; enabled: boolean }>(endpoint, { signal: controller.signal })
    editions.value = data.editions
    history.value = data.history
    if (data.history.some(({ run }) => run.id === pendingRunId.value)) pendingRunId.value = ''
    enabled.value = data.enabled
    if (!editionId.value && !draft.value) {
      editionId.value = editions.value.filter(item => item.adoptedVersion !== null)
        .sort((a, b) => b.adoptedVersion! - a.adoptedVersion!)[0]?.id ?? ''
    }
  } catch {
    if (!controller.signal.aborted) error.value = '翻訳履歴を取得できませんでした。'
  } finally {
    refreshing.value = false
  }
}

watch([editionId, draft], async ([artifactId, isDraft], _previous, onCleanup) => {
  paragraphs.value = []
  paragraph.value = 0
  loadingInput.value = false
  if (!artifactId) return
  const request = new AbortController()
  onCleanup(() => request.abort())
  loadingInput.value = true
  try {
    const data = await ofetch<{ paragraphs: string[] }>(endpoint, {
      query: { artifactId, mode: isDraft ? 'draft' : 'adopted' }, signal: request.signal,
    })
    if (!request.signal.aborted) paragraphs.value = data.paragraphs
  } catch {
    if (!request.signal.aborted) error.value = '指定した校訂版の段落を取得できませんでした。'
  } finally {
    if (!request.signal.aborted) loadingInput.value = false
  }
})

function toggle(event: Event) {
  open.value = (event.currentTarget as HTMLDetailsElement).open
  if (open.value) void refresh()
}

function changeMode() {
  editionId.value = draft.value ? '' : editions.value.filter(item => item.adoptedVersion !== null)
    .sort((a, b) => b.adoptedVersion! - a.adoptedVersion!)[0]?.id ?? ''
}

async function submit() {
  submitting.value = true
  error.value = ''
  try {
    const { runId } = await ofetch<{ runId: string }>(endpoint, {
      method: 'POST', retry: 0, signal: controller.signal,
      body: { artifactId: editionId.value, mode: draft.value ? 'draft' : 'adopted', paragraph: paragraph.value },
    })
    pendingRunId.value = runId
    await refresh()
  } catch (cause) {
    if (controller.signal.aborted) return
    const response = cause as { data?: { error?: { message?: string } } }
    error.value = response.data?.error?.message ?? '翻訳を開始できませんでした。'
  } finally {
    submitting.value = false
  }
}

const timer = window.setInterval(() => {
  if (open.value && (pendingRunId.value || history.value.some(({ run }) => run.status === 'pending' || run.status === 'running'))) void refresh()
}, 2000)
onBeforeUnmount(() => {
  controller.abort()
  window.clearInterval(timer)
})
</script>

<template>
  <details class="translation-panel" @toggle="toggle">
    <summary>AI現代語訳</summary>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="!enabled && !refreshing">翻訳モックは無効です。</p>
    <form v-else-if="enabled" @submit.prevent="submit">
      <label><input v-model="draft" type="checkbox" @change="changeMode"> 保存済みの校訂版を草稿として指定する</label>
      <label>
        校訂版
        <select v-model="editionId">
          <option value="">選択してください</option>
          <option v-for="edition in editions.filter(item => draft === (item.adoptedVersion === null))" :key="edition.id" :value="edition.id">
            {{ draft ? '草稿' : '正式採用本文' }} 第{{ draft ? edition.draftVersion : edition.adoptedVersion }}版（{{ edition.id.slice(0, 8) }}）
          </option>
        </select>
      </label>
      <label v-if="paragraphs.length">
        対象段落
        <select v-model="paragraph">
          <option v-for="(text, index) in paragraphs" :key="index" :value="index" :disabled="text.length > 8000">
            第{{ index + 1 }}段落 {{ text.slice(0, 50) }}
          </option>
        </select>
      </label>
      <p v-if="loadingInput" role="status">段落を取得しています。</p>
      <div v-if="paragraphs[paragraph]">
        <strong>翻訳対象の原文</strong>
        <p class="translation-text">{{ paragraphs[paragraph] }}</p>
      </div>
      <button type="submit" :disabled="submitting || loadingInput || !paragraphs[paragraph] || paragraphs[paragraph].length > 8000">
        モックで現代語訳を実行
      </button>
    </form>
    <section aria-label="現代語訳の履歴">
      <h3>翻訳履歴</h3>
      <button type="button" :disabled="refreshing" @click="refresh">履歴を更新</button>
      <p v-if="!history.length && !refreshing">翻訳履歴はありません。</p>
      <details v-for="item in history" :key="item.run.id">
        <summary>{{ statusLabels[item.run.status] }}・{{ new Date(item.run.createdAt).toLocaleString('ja-JP') }}・第{{ item.run.inputVersion }}版</summary>
        <dl v-if="item.result">
          <dt>入力</dt>
          <dd>{{ item.result.reference.mode === 'draft' ? '校訂草稿' : '正式採用本文' }} 第{{ item.result.reference.version }}版・第{{ item.result.reference.paragraph + 1 }}段落</dd>
          <dt>原文</dt><dd class="translation-text">{{ item.result.sourceText }}</dd>
          <dt>現代語訳（モック）</dt><dd class="translation-text">{{ item.result.translation }}</dd>
          <dt>補足</dt><dd>{{ item.result.notes.join('／') || 'なし' }}</dd>
          <dt>曖昧さ・不確実性</dt><dd>{{ item.result.uncertainties.join('／') || 'なし' }}</dd>
          <dt>解釈上の注意</dt><dd>{{ item.result.interpretationCautions.join('／') || 'なし' }}</dd>
          <dt>原文参照</dt><dd>校訂成果 {{ item.result.reference.artifactId }}<br>入力ハッシュ {{ item.result.reference.inputHash }}</dd>
          <dt>来歴</dt><dd>{{ item.result.reference.model }}・{{ item.result.reference.promptVersion }}<br>
            Run {{ item.run.id }}<br>Attempt {{ item.result.provenance.attemptId }}<br>
            成果 {{ item.artifactId }}<br>生成日時 {{ new Date(item.result.provenance.generatedAt).toLocaleString('ja-JP') }}
          </dd>
        </dl>
      </details>
    </section>
  </details>
</template>

<style scoped>
.translation-panel { margin-block: 1rem; overflow-wrap: anywhere; }
.translation-panel form, .translation-panel section { display: grid; justify-items: start; gap: .5rem; margin-block: .75rem; }
.translation-panel select { max-width: 100%; }
.translation-text { white-space: pre-wrap; }
</style>
