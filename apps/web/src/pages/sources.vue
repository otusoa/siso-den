<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { FetchError, ofetch } from 'ofetch'
import { listSourcesDtoSchema, revisionDtoSchema } from '@siso-den/shared'
import type { RevisionDto, SourceDto } from '@siso-den/shared'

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
const page = new AbortController()
const selected = computed(() => sources.value.find((source) => String(source.id) === route.query.id))
const version = computed(() => typeof route.query.version === 'string' ? route.query.version : undefined)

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

const canEditOcr = computed(() => {
  if (!selected.value || (userRole.value !== 'owner' && userRole.value !== 'researcher')) return false
  return !(selected.value.visibility === 'owner' && userRole.value !== 'owner')
})

onMounted(async () => {
  await loadSources()
  try {
    const session = await ofetch<{ user?: { role?: string } }>('/api/auth/get-session', { retry: 0, signal: page.signal })
    userRole.value = session?.user?.role
  } catch {
    // ロールを取得できない場合も校訂機能のリンクを出さないだけで、閲覧には影響しない
  }
})
onBeforeUnmount(() => page.abort())
</script>

<template>
  <main>
    <h1>{{ selected?.title ?? '史料を読む' }}</h1>
    <p v-if="state === 'loading'" role="status">読み込んでいます。</p>
    <template v-else-if="state === 'error'">
      <p role="alert">{{ message || '史料一覧を読み込めませんでした。' }}</p>
      <button type="button" @click="loadSources">再読み込み</button>
    </template>
    <template v-else>
      <button type="button" :disabled="busy" @click="signOut">ログアウト</button>
      <h2 v-if="!selected">史料一覧</h2>
      <p v-if="!selected && !sources.length">閲覧できる史料はありません。</p>
      <ul v-if="!selected && sources.length" class="source-list">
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
