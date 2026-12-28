<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { FetchError, ofetch } from 'ofetch'
import { apiErrorSchema, listOriginalFilesDtoSchema, listSourcesDtoSchema, revisionDtoSchema, runDtoSchema } from '@siso-den/shared'
import type { OriginalFileDto, RevisionDto, SourceDto } from '@siso-den/shared'
import SourceRegistration from '../components/SourceRegistration.vue'

const route = useRoute()
const router = useRouter()
const sources = ref<SourceDto[]>([])
const revision = ref<RevisionDto>()
const state = ref<'loading' | 'ready' | 'error'>('loading')
const message = ref('')
const revisionMessage = ref('')
const busy = ref(false)
const vertical = ref(false)
const userRole = ref<string>()
const stopped = ref(false)
const sessionChecked = ref(false)
const page = new AbortController()
const selected = computed(() => sources.value.find((source) => String(source.id) === route.query.id))
const version = computed(() => typeof route.query.version === 'string' ? route.query.version : undefined)
const canRegister = computed(() => userRole.value === 'owner' && !stopped.value)
const registering = computed(() => route.query.register === '1' && !route.query.id)
const uploading = computed(() => route.query.upload === '1' && !!selected.value && !!revision.value)
const originals = ref<OriginalFileDto[]>([])
const originalsMessage = ref('')
const originalId = ref('')
const original = computed(() => originals.value.find(file => file.id === originalId.value))
const previewPage = ref(1)
const requestedPage = ref(1)
const previewFailed = ref(false)
const ocrBusy = ref(false)
const ocrMessage = ref('')
const ocrQueued = ref(false)
const bibliography = computed(() => [
  ['著者・編者', revision.value?.metadata.author],
  ['成立年代', revision.value?.metadata.period],
  ['出典・所蔵機関', revision.value?.metadata.provenance],
  ['説明・備考', revision.value?.metadata.description],
].flatMap(([label, value]) => typeof label === 'string' && typeof value === 'string' && value ? [{ label, value }] : []))

function clearPrivateData() {
  sources.value = []
  revision.value = undefined
}

async function redirectToLogin(returnTo?: string) {
  clearPrivateData()
  state.value = 'loading'
  await router.replace({ path: '/login', query: returnTo ? { returnTo } : {} })
}

async function loadSources() {
  clearPrivateData()
  message.value = ''
  state.value = 'loading'
  try {
    const result = await ofetch('/api/sources', { retry: 0, signal: page.signal })
    sources.value = listSourcesDtoSchema.parse(result).sources
    state.value = 'ready'
  } catch (error) {
    if (page.signal.aborted) return
    if (error instanceof FetchError && error.status === 401) {
      await redirectToLogin(route.fullPath)
      return
    }
    state.value = 'error'
  }
}

async function signOut() {
  busy.value = true
  clearPrivateData()
  state.value = 'loading'
  try {
    await ofetch('/api/auth/sign-out', { method: 'POST', signal: page.signal, retry: 0 })
    await redirectToLogin()
  } catch {
    state.value = 'error'
    message.value = 'ログアウトを確認できませんでした。'
  } finally {
    busy.value = false
  }
}

watch([selected, version], async ([source, requestedVersion], _, onCleanup) => {
  revision.value = undefined
  revisionMessage.value = ''
  if (!source || !requestedVersion) return
  const request = new AbortController()
  onCleanup(() => request.abort())
  revisionMessage.value = '原文を読み込んでいます。'
  try {
    const result = await ofetch(`/api/sources/${source.id}/revisions/${encodeURIComponent(requestedVersion)}`, {
      retry: 0, signal: request.signal,
    })
    if (request.signal.aborted) return
    revision.value = revisionDtoSchema.parse(result)
    revisionMessage.value = ''
  } catch (error) {
    if (request.signal.aborted) return
    if (error instanceof FetchError && error.status === 401) {
      await redirectToLogin(route.fullPath)
      return
    }
    revisionMessage.value = error instanceof FetchError && error.status === 404
      ? '対象の版を閲覧できません。' : '原文を読み込めませんでした。'
  }
}, { immediate: true })

watch([selected, version], async ([source, requestedVersion], _, onCleanup) => {
  originals.value = []
  originalId.value = ''
  originalsMessage.value = ''
  if (!source || !requestedVersion) return
  const request = new AbortController()
  onCleanup(() => request.abort())
  try {
    const result = await ofetch(`/api/sources/${source.id}/originals`, {
      query: { version: requestedVersion }, retry: 0, signal: request.signal,
    })
    if (request.signal.aborted) return
    originals.value = listOriginalFilesDtoSchema.parse(result).originals
    originalId.value = originals.value.find(file => file.mimeType === 'application/pdf')?.id ?? originals.value[0]?.id ?? ''
  } catch (cause) {
    if (request.signal.aborted) return
    if (cause instanceof FetchError && cause.status === 401) {
      await redirectToLogin(route.fullPath)
      return
    }
    originalsMessage.value = '原典ファイル一覧を読み込めませんでした。'
  }
}, { immediate: true })

watch(originalId, () => {
  requestedPage.value = 1
  previewPage.value = 1
  ocrMessage.value = ''
  ocrQueued.value = false
})
watch([originalId, previewPage], () => { previewFailed.value = false })

async function openSavedSource(source: SourceDto, savedVersion: number) {
  await router.replace({ path: '/sources', query: { id: source.id, version: savedVersion } })
  await loadSources()
}

async function requestOcr() {
  const file = original.value
  if (!file || ocrBusy.value || ocrQueued.value) return
  ocrBusy.value = true
  ocrMessage.value = ''
  try {
    const run = runDtoSchema.parse(await ofetch(`/api/sources/${file.sourceId}/runs`, {
      method: 'POST', retry: 0, signal: page.signal,
      body: { kind: 'ocr', originalFileId: file.id, inputVersion: file.version },
    }))
    if (original.value?.id !== file.id) return
    ocrQueued.value = true
    ocrMessage.value = `OCRを受け付けました（${run.status === 'pending' ? '実行待ち' : run.status}）。結果ができたら確認・校訂画面で確認できます。`
  } catch (cause) {
    if (page.signal.aborted || original.value?.id !== file.id) return
    const body = cause instanceof FetchError && apiErrorSchema.safeParse(cause.data)
    ocrMessage.value = body && body.success ? body.data.error.message : 'OCRの受付結果を確認できませんでした。'
    if (!(cause instanceof FetchError) || !cause.status) ocrQueued.value = true
  } finally {
    ocrBusy.value = false
  }
}

const canEditOcr = computed(() => {
  if (stopped.value || !selected.value || (userRole.value !== 'owner' && userRole.value !== 'researcher')) return false
  return !(selected.value.visibility === 'owner' && userRole.value !== 'owner')
})

onMounted(async () => {
  await loadSources()
  try {
    const session = await ofetch<{ user?: { role?: string; stopped?: boolean } }>('/api/auth/get-session', { retry: 0, signal: page.signal })
    userRole.value = session?.user?.role
    stopped.value = session?.user?.stopped === true
  } catch {
    // ロールを取得できない場合も校訂機能のリンクを出さないだけで、閲覧には影響しない
  } finally {
    sessionChecked.value = true
  }
})
onBeforeUnmount(() => page.abort())
</script>

<template>
  <main>
    <h1>{{ registering ? '新規史料登録' : selected?.title ?? '史料を読む' }}</h1>
    <p v-if="state === 'loading'" role="status">読み込んでいます。</p>
    <template v-else-if="state === 'error'">
      <p role="alert">{{ message || '史料一覧を読み込めませんでした。' }}</p>
      <button type="button" @click="loadSources">再読み込み</button>
    </template>
    <template v-else>
      <button v-if="!registering && !uploading" type="button" :disabled="busy" @click="signOut">ログアウト</button>
      <template v-if="registering">
        <p><RouterLink to="/sources">史料一覧に戻る</RouterLink></p>
        <SourceRegistration v-if="canRegister" @complete="openSavedSource" />
        <p v-else-if="sessionChecked" role="status">史料を登録するにはオーナー権限が必要です。</p>
        <p v-else role="status">登録権限を確認しています…</p>
      </template>
      <h2 v-if="!selected && !registering">史料一覧</h2>
      <p v-if="canRegister && !selected && !registering"><RouterLink to="/sources?register=1">新規史料登録</RouterLink></p>
      <p v-if="!selected && !registering && !sources.length">閲覧できる史料はありません。</p>
      <ul v-if="!selected && !registering && sources.length" class="source-list">
        <li v-for="source in sources" :key="source.id">
          <RouterLink :to="{ path: '/sources', query: { id: source.id, version: source.currentVersion } }">
            {{ source.title }}（第{{ source.currentVersion }}版）
          </RouterLink>
        </li>
      </ul>
      <p v-if="route.query.id && !selected" role="status">対象の史料を閲覧できません。</p>
      <section v-if="selected" aria-labelledby="source-heading">
        <p><RouterLink to="/sources">史料一覧に戻る</RouterLink></p>
        <h2 id="source-heading">原文（第{{ version }}版）</h2>
        <dl v-if="bibliography.length" class="grid gap-1">
          <template v-for="field in bibliography" :key="field.label">
            <dt>{{ field.label }}</dt><dd class="whitespace-pre-wrap">{{ field.value }}</dd>
          </template>
        </dl>
        <template v-if="canRegister && revision">
          <p v-if="!uploading"><RouterLink :to="{ query: { id: selected.id, version, upload: '1' } }">原典PDFを追加</RouterLink></p>
          <template v-else>
            <p><RouterLink :to="{ query: { id: selected.id, version } }">史料の詳細に戻る</RouterLink></p>
            <SourceRegistration :key="selected.id + ':' + version" :source="selected" :version="revision.version" @complete="openSavedSource" />
          </template>
        </template>
        <p v-if="originalsMessage" role="alert">{{ originalsMessage }}</p>
        <section v-if="original" class="grid gap-3" aria-label="原典プレビュー">
          <h3>原典プレビュー</h3>
          <label>原典ファイル
            <select v-model="originalId">
              <option v-for="file in originals" :key="file.id" :value="file.id">{{ file.filename }}</option>
            </select>
          </label>
          <form v-if="original.mimeType === 'application/pdf'" class="flex flex-wrap gap-2" @submit.prevent="previewPage = requestedPage">
            <label>ページ <input v-model.number="requestedPage" type="number" min="1" max="2147483647" required class="w-24"></label>
            <button type="submit">ページを表示</button>
          </form>
          <img v-if="!previewFailed" :key="original.id + ':' + previewPage"
            :src="`/api/sources/${selected.id}/originals/${original.id}/preview?page=${previewPage}`"
            :alt="`原典の ${previewPage} ページ`" class="max-w-full max-h-160 object-contain object-left" @error="previewFailed = true">
          <p v-else role="alert">原典ページを表示できませんでした。ページ番号を確認してください。</p>
          <p><a :href="`/api/sources/${selected.id}/originals/${original.id}`">原典をダウンロード</a></p>
          <details v-if="canEditOcr && (original.mimeType === 'application/pdf' || original.mimeType.startsWith('image/'))">
            <summary>OCR実行設定</summary>
            <p>選択中の原典「{{ original.filename }}」の全ページをOCRします。</p>
            <button type="button" :disabled="ocrBusy || ocrQueued" @click="requestOcr">OCRを実行</button>
            <p v-if="ocrMessage" role="status">{{ ocrMessage }}</p>
          </details>
        </section>
        <p v-if="canEditOcr" class="ocr-entry">
          <RouterLink :to="{ path: '/ocr-review', query: { id: selected.id } }">OCR結果の確認・校訂</RouterLink>
        </p>
        <p v-if="revisionMessage" role="status">{{ revisionMessage }}</p>
        <template v-else-if="revision?.body">
          <label class="writing-option"><input v-model="vertical" type="checkbox"> 縦書き</label>
          <div class="original-panel" :tabindex="vertical ? 0 : undefined">
            <p class="original-text" :class="{ vertical }">{{ revision.body }}</p>
          </div>
        </template>
        <p v-else-if="revision">この版の原文はまだ登録されていません。</p>
      </section>
    </template>
  </main>
</template>

<style scoped>
main {
  max-width: 65rem;
  overflow-wrap: anywhere;
}

.original-text {
  margin: 0;
  max-width: 42em;
  white-space: pre-wrap;
  font-family: var(--reading-font);
  font-size: clamp(1.125rem, 1.03rem + 0.45vw, 1.35rem);
  line-height: 1.85;
}

.writing-option {
  display: inline-flex;
  align-items: center;
  min-height: 2.75rem;
}

.original-panel {
  margin-block-start: 0.75rem;
  padding: clamp(1rem, 3vw, 2rem);
  border: 1px solid var(--rule);
  border-radius: 0.75rem;
  background: var(--surface);
  overflow: auto;
}

.source-list {
  padding-inline-start: 0;
  list-style: none;
}

.source-list a {
  display: block;
  padding: 0.75rem;
  background: var(--surface);
  border-bottom: 1px solid var(--rule);
}

@media (min-width: 48rem) {
  .original-text.vertical {
    writing-mode: vertical-rl;
    max-block-size: none;
    max-inline-size: 24rem;
  }
}

@media (max-width: 47.999rem) {
  .writing-option { display: none; }
}
</style>
