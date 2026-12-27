<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { FetchError, ofetch } from 'ofetch'
import {
  artifactDetailDtoSchema,
  listArtifactsDtoSchema,
  listSourcesDtoSchema,
} from '@siso-den/shared'
import type { ArtifactDetailDto, ArtifactDto, SourceDto } from '@siso-den/shared'

type LeftView = 'ocr' | 'image' | 'xml' | 'revision'

const route = useRoute()
const router = useRouter()
const page = new AbortController()

const sources = ref<SourceDto[]>([])
const userRole = ref<string>()
const artifacts = ref<ArtifactDto[]>([])
const detail = ref<ArtifactDetailDto>()
const leftView = ref<LeftView>('ocr')
const xmlKind = ref<'alto' | 'raw'>('alto')

const draftText = ref('')
const lastSavedText = ref('')
const editorBaseVersionId = ref<string | null>(null)
const dirty = computed(() => draftText.value !== lastSavedText.value)

const state = ref<'loading' | 'ready' | 'error'>('loading')
const message = ref('')
const saveMessage = ref('')
const saveError = ref('')
const conflictHeadId = ref<string | null>(null)
const adoptMessage = ref('')
const adoptError = ref('')

const showAdoptConfirm = ref(false)
const adoptTargetId = ref('')
const saving = ref(false)
const adopting = ref(false)
const compareIds = ref<string[]>([])
const compareItems = ref<ArtifactDto[]>([])
const compareError = ref('')
const referenceRevision = ref<ArtifactDto>()
const pendingSwitch = ref<{ sourceId: number, baseId?: string } | null>(null)
const previewPage = ref(1)
const previewFailed = ref(false)

const sourceId = computed(() => {
  const raw = typeof route.query.id === 'string' ? Number(route.query.id) : NaN
  return Number.isInteger(raw) && raw > 0 ? raw : undefined
})
const selectedSource = computed(() => sources.value.find((s) => s.id === sourceId.value))
const selectedBaseId = computed(() => typeof route.query.artifact === 'string' ? route.query.artifact : undefined)

const selectedBase = computed(() => artifacts.value.find((a) => a.id === selectedBaseId.value && a.kind === 'ocr_alto'))
const baseAltos = computed(() => artifacts.value.filter((a) => a.kind === 'ocr_alto'))
const rawXml = computed(() => {
  const raw = artifacts.value.find((a) => a.kind === 'ocr_raw' && (selectedBase.value ? a.runId === selectedBase.value.runId : false))
  const pages = raw && Array.isArray(raw.body.pages) ? raw.body.pages : []
  const match = pages.find((p) => p && typeof p === 'object' && 'page' in p && p.page === previewPage.value) as { xml?: string } | undefined
  return match?.xml ?? (pages[0] && typeof pages[0] === 'object' && 'xml' in pages[0] && typeof pages[0].xml === 'string' ? pages[0].xml : '')
})
const altoXml = computed(() => {
  const pages = selectedBase.value && Array.isArray(selectedBase.value.body.pages) ? selectedBase.value.body.pages : []
  const match = pages.find((p) => p && typeof p === 'object' && 'page' in p && p.page === previewPage.value) as { xml?: string } | undefined
  return match?.xml ?? ''
})
const previewPages = computed(() => {
  const pages = selectedBase.value && Array.isArray(selectedBase.value.body.pages) ? selectedBase.value.body.pages : []
  const numbers = pages.map((p) => p && typeof p === 'object' && 'page' in p && typeof p.page === 'number' ? p.page : 1)
  return numbers.length ? numbers : [1]
})
const previewUrl = computed(() => {
  const fileId = selectedBase.value?.originalFileId
  if (!fileId || !selectedSource.value) return ''
  return `/api/sources/${selectedSource.value.id}/originals/${encodeURIComponent(fileId)}/preview?page=${previewPage.value}`
})

const canEditOnSource = computed(() => {
  const s = selectedSource.value
  if (!s || (userRole.value !== 'owner' && userRole.value !== 'researcher')) return false
  return !(s.visibility === 'owner' && userRole.value !== 'owner')
})

const versionsWithMeta = computed(() => {
  if (!detail.value) return []
  const adoptionByArtifact = new Map(detail.value.editorial.adoptions.map((a) => [a.artifactId, a.version]))
  return detail.value.editorial.versions.map((v) => ({
    ...v,
    adoptedVersion: adoptionByArtifact.get(v.id),
    isHead: v.id === detail.value?.editorial.headArtifactId,
  }))
})

function formatTime(iso: string) {
  return new Date(iso).toLocaleString('ja-JP')
}

function textOfArtifact(a: ArtifactDto | undefined): string {
  if (!a) return ''
  if (a.kind === 'ocr_revised' && typeof a.body.text === 'string') return a.body.text
  const pages = Array.isArray(a.body.pages) ? a.body.pages : []
  return pages.map((p) => (p && typeof p === 'object' && 'text' in p && typeof p.text === 'string' ? p.text : '')).join('\n\n')
}

function rawXmlOf(a: ArtifactDto): string {
  const pages = Array.isArray(a.body.pages) ? a.body.pages : []
  const first = pages[0]
  if (first && typeof first === 'object' && 'xml' in first && typeof first.xml === 'string') return first.xml
  return ''
}

function kindLabel(a: ArtifactDto) {
  if (a.kind === 'ocr_raw') return '生XML'
  if (a.kind === 'ocr_alto') return 'ALTO 4.4'
  if (a.kind === 'ocr_revised') return '校訂版'
  return a.kind
}

function statusLabel(a: ArtifactDto) {
  const adoptions = detail.value?.editorial.adoptions ?? []
  if (a.kind === 'ocr_alto') return '基礎のOCR結果（変更不可）'
  if (a.adopted) {
    const v = adoptions.find((item) => item.artifactId === a.id)?.version
    return v ? `採用済み（第${v}版）` : '採用済み'
  }
  if (a.id === detail.value?.editorial.headArtifactId) return '最新の校訂（未採用）'
  return '保存済みの校訂（未採用）'
}

function sourceRangeLabel(a: ArtifactDto) {
  const baseVer = a.inputVersion ?? a.outputVersion
  if (a.pageFrom && a.pageTo) return `第${baseVer}版 p.${a.pageFrom}–${a.pageTo}`
  if (a.pageFrom) return `第${baseVer}版 p.${a.pageFrom}`
  return `第${baseVer}版`
}

async function redirectIfUnauthorized(error: unknown) {
  if (error instanceof FetchError && error.status === 401) {
    await router.replace({ path: '/login', query: { returnTo: route.fullPath } })
    return true
  }
  return false
}

async function loadSources() {
  const raw = await ofetch('/api/sources', { retry: 0, signal: page.signal })
  sources.value = listSourcesDtoSchema.parse(raw).sources
}

async function refreshArtifacts() {
  if (!sourceId.value) return
  const raw = await ofetch(`/api/sources/${sourceId.value}/artifacts`, { retry: 0, signal: page.signal })
  artifacts.value = listArtifactsDtoSchema.parse(raw).artifacts
}

async function refreshDetail() {
  if (!selectedBaseId.value) {
    detail.value = undefined
    return
  }
  const raw = await ofetch(`/api/artifacts/${selectedBaseId.value}`, { retry: 0, signal: page.signal })
  detail.value = artifactDetailDtoSchema.parse(raw)
}

// 系列を切り替えたときに編集欄を初期化する（自動上書きではなく開始時のみ）
async function resetEditorForSeries() {
  saveMessage.value = ''
  saveError.value = ''
  adoptMessage.value = ''
  adoptError.value = ''
  conflictHeadId.value = null
  showAdoptConfirm.value = false
  referenceRevision.value = undefined
  compareItems.value = []
  compareIds.value = []
  leftView.value = 'ocr'
  const base = selectedBase.value
  if (!base || !detail.value) return
  previewPage.value = previewPages.value[0] ?? 1
  previewFailed.value = false

  const headId = detail.value.editorial.headArtifactId
  adoptTargetId.value = headId ?? ''
  editorBaseVersionId.value = headId
  if (headId) {
    const raw = await ofetch(`/api/artifacts/${headId}`, { retry: 0, signal: page.signal })
    const headDto = (raw as { artifact?: ArtifactDto }).artifact
    if (headDto && typeof headDto.body.text === 'string') {
      draftText.value = headDto.body.text
    } else {
      draftText.value = textOfArtifact(base)
    }
  } else {
    draftText.value = textOfArtifact(base)
  }
  lastSavedText.value = draftText.value
}

async function loadInitial() {
  state.value = 'loading'
  message.value = ''
  try {
    await loadSources()
    const session = await ofetch<{ user?: { role?: string } }>('/api/auth/get-session', { retry: 0, signal: page.signal })
    userRole.value = session?.user?.role
    if (sourceId.value) {
      await refreshArtifacts()
      if (!selectedBaseId.value && baseAltos.value[0]) {
        await router.replace({ path: '/ocr-review', query: { id: sourceId.value, artifact: baseAltos.value[0].id } })
      }
      await refreshDetail()
      await resetEditorForSeries()
    }
    state.value = 'ready'
  } catch (error) {
    if (page.signal.aborted) return
    if (await redirectIfUnauthorized(error)) return
    state.value = 'error'
  }
}

// URLの id / artifact の変化に追従しつつ、未保存の変更がある場合は切り替え前に確認する
watch([() => route.query.id, () => route.query.artifact], async ([newSourceId, newBaseId], [oldSourceId, oldBaseId]) => {
  if (state.value !== 'ready') return
  if (newSourceId === oldSourceId && newBaseId === oldBaseId) return
  const targetId = typeof newSourceId === 'string' ? Number(newSourceId) : NaN
  const targetBase = typeof newBaseId === 'string' ? newBaseId : undefined
  if (dirty.value) {
    pendingSwitch.value = { sourceId: targetId, baseId: targetBase }
    // 一旦前のURLに戻して編集内容を守る
    await router.replace({ path: '/ocr-review', query: {
      ...(sourceId.value ? { id: String(sourceId.value) } : {}),
      ...(selectedBaseId.value ? { artifact: selectedBaseId.value } : {}),
    } })
    return
  }
  await applyRouteSelection()
}, { flush: 'post' })

async function applyRouteSelection() {
  pendingSwitch.value = null
  state.value = 'loading'
  try {
    await loadSources()
    await refreshArtifacts()
    await refreshDetail()
    await resetEditorForSeries()
    state.value = 'ready'
  } catch (error) {
    if (await redirectIfUnauthorized(error)) return
    state.value = 'error'
  }
}

function confirmDiscardSwitch() {
  lastSavedText.value = draftText.value // dirty をリセットして切り替えを許可
  applyRouteSelection()
}

function cancelDiscardSwitch() {
  pendingSwitch.value = null
}

async function selectBaseArtifact(id: string) {
  if (id === selectedBaseId.value) return
  if (dirty.value) {
    pendingSwitch.value = { sourceId: sourceId.value ?? 0, baseId: id }
    return
  }
  await router.push({ path: '/ocr-review', query: { id: sourceId.value, artifact: id } })
}

async function confirmPendingSwitch() {
  const target = pendingSwitch.value
  if (!target) return
  lastSavedText.value = draftText.value
  pendingSwitch.value = null
  await router.push({ path: '/ocr-review', query: { id: target.sourceId, artifact: target.baseId } })
}

function toggleCompare(id: string) {
  compareError.value = ''
  if (compareIds.value.includes(id)) {
    compareIds.value = compareIds.value.filter((item) => item !== id)
    return
  }
  if (compareIds.value.length >= 2) {
    compareError.value = '比較する成果は一度に2件まで選べます。'
    return
  }
  compareIds.value.push(id)
}

async function runCompare() {
  if (compareIds.value.length !== 2) return
  compareError.value = ''
  try {
    const loaded = await Promise.all(compareIds.value.map(async (id) => {
      const raw = await ofetch(`/api/artifacts/${id}`, { retry: 0, signal: page.signal })
      return artifactDetailDtoSchema.parse(raw).artifact
    }))
    compareItems.value = loaded
  } catch (error) {
    if (await redirectIfUnauthorized(error)) return
    compareError.value = '比較する成果を読み込めませんでした。'
  }
}

async function showRevisionOnLeft(id: string) {
  try {
    const raw = await ofetch(`/api/artifacts/${id}`, { retry: 0, signal: page.signal })
    referenceRevision.value = artifactDetailDtoSchema.parse(raw).artifact
    leftView.value = 'revision'
  } catch (error) {
    if (await redirectIfUnauthorized(error)) return
    saveError.value = '校訂版を読み込めませんでした。'
  }
}

async function copyRevisionToEditor(id: string) {
  saveError.value = ''
  try {
    const raw = await ofetch(`/api/artifacts/${id}`, { retry: 0, signal: page.signal })
    const item = artifactDetailDtoSchema.parse(raw).artifact
    if (typeof item.body.text === 'string') {
      draftText.value = item.body.text
      saveMessage.value = '選んだ校訂版の本文を編集欄に写しました（保存すると現在の最新版から新しい版として保存されます）。'
    }
  } catch (error) {
    if (await redirectIfUnauthorized(error)) return
    saveError.value = '校訂版を読み込めませんでした。'
  }
}

function selectAdoptCandidate(id: string) {
  adoptTargetId.value = id
  showAdoptConfirm.value = false
  adoptMessage.value = ''
}

async function saveRevision() {
  if (!selectedBaseId.value || saving.value || !canEditOnSource.value) return
  saving.value = true
  saveError.value = ''
  saveMessage.value = ''
  conflictHeadId.value = null
  try {
    const raw = await ofetch(`/api/artifacts/${selectedBaseId.value}/revisions`, {
      method: 'POST',
      retry: 0,
      signal: page.signal,
      body: { text: draftText.value, baseVersionId: editorBaseVersionId.value },
    })
    const created = (raw as { artifact: ArtifactDto }).artifact
    lastSavedText.value = draftText.value
    editorBaseVersionId.value = created.id
    saving.value = false
    saveMessage.value = `保存済み（${formatTime(created.createdAt)} に新しい校訂版として保存しました）`
    try {
      await refreshArtifacts()
      await refreshDetail()
    } catch {
      // 保存自体は成功しているため、一覧の再読み込み失敗で保存結果を消さない
    }
    // 選択肢が存在するようになってから値を入れる（select の v-model 表示同期を確実にする）
    adoptTargetId.value = created.id
  } catch (error) {
    if (await redirectIfUnauthorized(error)) return
    if (error instanceof FetchError && error.status === 409) {
      conflictHeadId.value = (error.data as { currentHeadArtifactId?: string | null } | undefined)?.currentHeadArtifactId ?? null
      saveError.value = 'ほかの編集によって新しい校訂版が保存されています。あなたの入力内容は消えていません。最新の校訂版を読み込んで内容を比べてから、もう一度保存してください。'
    } else if (error instanceof FetchError && error.status === 403) {
      saveError.value = '校訂を保存する権限がありません。'
    } else {
      saveError.value = '校訂版を保存できませんでした。入力内容はこの画面に残っています。もう一度保存を試してください。'
    }
  } finally {
    saving.value = false
  }
}

async function reloadLatestHead() {
  try {
    await refreshDetail()
    if (detail.value?.editorial.headArtifactId) {
      editorBaseVersionId.value = detail.value.editorial.headArtifactId
      await showRevisionOnLeft(detail.value.editorial.headArtifactId)
      saveError.value = ''
      saveMessage.value = '最新の校訂版を左に表示しました。右のあなたの入力は残っています。内容を合わせて保存してください。'
    }
  } catch (error) {
    if (await redirectIfUnauthorized(error)) return
    saveError.value = '最新の校訂版を読み込めませんでした。'
  }
}

async function confirmAdopt() {
  if (!adoptTargetId.value || !selectedSource.value || adopting.value) return
  adopting.value = true
  adoptError.value = ''
  adoptMessage.value = ''
  try {
    const raw = await ofetch(`/api/artifacts/${adoptTargetId.value}/adopt`, {
      method: 'POST',
      retry: 0,
      signal: page.signal,
      body: { expectedSourceVersion: selectedSource.value.currentVersion },
    })
    const result = raw as { revision: { version: number }, adoption: { artifactId: string, version: number } }
    showAdoptConfirm.value = false
    // 「原文閲覧に戻る」のリンク先版番号（currentVersion）を更新してから「採用済み」を表示する
    await loadSources()
    await refreshArtifacts().catch(() => {})
    await refreshDetail().catch(() => {})
    adoptMessage.value = `採用済み（第${result.revision.version}版として正式な原文に追加しました）`
  } catch (error) {
    if (await redirectIfUnauthorized(error)) return
    if (error instanceof FetchError && error.status === 409) {
      adoptError.value = 'この校訂版はすでに採用されているか、史料の版が更新されています。「最新の状態に更新」を押してから確認してください。'
    } else if (error instanceof FetchError && error.status === 403) {
      adoptError.value = '正式採用を行う権限がありません。'
    } else {
      adoptError.value = '採用を完了できませんでした。正式な原文は変更されていません。'
    }
  } finally {
    adopting.value = false
  }
}

async function reloadLatestState() {
  try {
    await loadSources()
    await refreshDetail()
    adoptError.value = ''
    adoptMessage.value = '最新の版の状態に更新しました。対象の校訂版と採用後の版番号を確認してから採用してください。'
  } catch (error) {
    if (await redirectIfUnauthorized(error)) return
    adoptError.value = '最新の状態を読み込めませんでした。'
  }
}

function changePreviewPage(delta: number) {
  const list = previewPages.value
  const index = Math.max(0, list.indexOf(previewPage.value)) + delta
  if (index >= 0 && index < list.length) {
    previewPage.value = list[index]!
    previewFailed.value = false
  }
}

onMounted(loadInitial)
onBeforeUnmount(() => page.abort())
</script>

<template>
  <main class="review-main">
    <h1>OCR結果の確認・校訂</h1>
    <p v-if="state === 'loading'" role="status">読み込んでいます。</p>
    <template v-else-if="state === 'error'">
      <p role="alert">情報を読み込めませんでした。もう一度お試しください。</p>
      <button type="button" @click="loadInitial">再読み込み</button>
    </template>

    <template v-else>
      <!-- 史料が指定されていない場合は、校訂可能な史料の一覧から選べるようにする -->
      <section v-if="!selectedSource" aria-labelledby="pick-source">
        <h2 id="pick-source">校訂する史料を選ぶ</h2>
        <ul class="simple-list">
          <li v-for="s in sources" :key="s.id">
            <RouterLink :to="{ path: '/ocr-review', query: { id: s.id } }">{{ s.title }}（現在 第{{ s.currentVersion }}版）</RouterLink>
          </li>
        </ul>
      </section>

      <template v-else>
        <div class="top-bar flex flex-wrap items-center justify-between gap-3">
          <div>
            <p class="back-link">
              <RouterLink :to="{ path: '/sources', query: { id: selectedSource.id, version: selectedSource.currentVersion } }">← 原文閲覧に戻る</RouterLink>
            </p>
            <h2 class="source-title">{{ selectedSource.title }}</h2>
            <p class="muted">現在の正式な原文: 第{{ selectedSource.currentVersion }}版</p>
          </div>
        </div>

        <div v-if="pendingSwitch" class="notice-box" role="alert">
          <p>未保存の編集があります。別のOCR成果へ切り替えると、入力中の変更は失われます。</p>
          <div class="flex flex-wrap gap-2">
            <button type="button" @click="confirmPendingSwitch">変更を破棄して切り替える</button>
            <button type="button" @click="cancelDiscardSwitch">このまま編集を続ける</button>
          </div>
        </div>

        <!-- 1. OCR成果の一覧 -->
        <section class="card" aria-labelledby="artifacts-heading">
          <h2 id="artifacts-heading">1. 確認するOCR成果を選ぶ</h2>
          <p class="muted">「ALTO 4.4」はOCRの正本となる成果、「生XML」はエンジンの出力そのもの、「校訂版」は人が編集して保存したものです。過去の成果は上書きされません。</p>
          <p v-if="!artifacts.length">この史料にはまだOCR成果がありません。先にOCRの実行を行ってください。</p>
          <ul v-else class="artifact-list">
            <li v-for="a in artifacts" :key="a.id" class="artifact-row" :class="{ selected: a.id === selectedBaseId || (a.kind === 'ocr_revised' && a.baseArtifactId === selectedBaseId) }">
              <label class="compare-check">
                <input type="checkbox" :checked="compareIds.includes(a.id)" @change="toggleCompare(a.id)">
                <span>比較</span>
              </label>
              <div class="artifact-meta">
                <strong>{{ kindLabel(a) }}</strong>
                <span>{{ sourceRangeLabel(a) }}</span>
                <span>{{ formatTime(a.createdAt) }}</span>
                <span>{{ a.kind === 'ocr_revised' || a.origin === 'human' ? '人間の校訂' : `NDLOCR-Lite ${a.engineVersion ?? ''}` }}</span>
                <span v-if="a.kind === 'ocr_alto' || a.kind === 'ocr_revised'" class="badge">{{ statusLabel(a) }}</span>
              </div>
              <div class="artifact-actions">
                <button
                  v-if="a.kind === 'ocr_alto'"
                  type="button"
                  :aria-pressed="a.id === selectedBaseId"
                  @click="selectBaseArtifact(a.id)"
                >
                  {{ a.id === selectedBaseId ? '選択中' : 'この成果で校訂' }}
                </button>
              </div>
            </li>
          </ul>
          <div class="flex flex-wrap items-center gap-3 mt-3">
            <button type="button" :disabled="compareIds.length !== 2" @click="runCompare">選んだ2件を比較</button>
            <span class="muted">{{ compareIds.length }}/2件を選択中</span>
          </div>
          <p v-if="compareError" role="status">{{ compareError }}</p>

          <div v-if="compareItems.length === 2" class="compare-area">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <h3>選んだ2件の比較</h3>
              <button type="button" @click="compareItems = []">比較を閉じる</button>
            </div>
            <div class="compare-grid">
              <div v-for="(item, index) in compareItems" :key="item.id" class="pane">
                <h4>{{ index === 0 ? 'A' : 'B' }}: {{ kindLabel(item) }}（{{ formatTime(item.createdAt) }}）</h4>
                <div v-if="item.kind === 'ocr_raw'" class="pre-text xml-text">{{ rawXmlOf(item) }}</div>
                <div v-else class="pre-text">{{ textOfArtifact(item) }}</div>
              </div>
            </div>
          </div>
        </section>

        <template v-if="selectedBase && detail">
          <!-- 校訂履歴（直線の系統） -->
          <section class="card" aria-labelledby="history-heading">
            <h2 id="history-heading">校訂の履歴</h2>
            <p v-if="!versionsWithMeta.length" class="muted">まだ保存された校訂版はありません。下の編集欄を「保存する」と最初の校訂版が作られます。</p>
            <ul v-else class="history-list">
              <li v-for="v in versionsWithMeta" :key="v.id" class="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {{ formatTime(v.createdAt) }}
                  <strong v-if="v.isHead">（最新の校訂）</strong>
                  <span v-if="v.adoptedVersion">（採用済み・第{{ v.adoptedVersion }}版）</span>
                </span>
                <span class="flex flex-wrap gap-2">
                  <button type="button" @click="showRevisionOnLeft(v.id)">左に表示</button>
                  <button v-if="canEditOnSource" type="button" @click="copyRevisionToEditor(v.id)">編集欄に写す</button>
                  <button v-if="!v.adopted" type="button" @click="selectAdoptCandidate(v.id); showAdoptConfirm = true">{{ v.isHead ? 'この版を採用へ進める' : 'この版を採用候補にする' }}</button>
                </span>
              </li>
            </ul>
          </section>

          <!-- 2. 校訂エリア -->
          <section class="card" aria-labelledby="edit-heading">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h2 id="edit-heading">2. 校訂する</h2>
              <p class="status-text" role="status">{{ dirty ? '● 編集中（未保存の変更があります）' : '保存済みの状態です' }}</p>
            </div>

            <div class="editor-grid">
              <div class="pane left-pane">
                <div class="switch-bar flex flex-wrap gap-2" role="group" aria-label="左側の表示切替">
                  <button type="button" :aria-pressed="leftView === 'ocr'" @click="leftView = 'ocr'">OCRの基礎結果</button>
                  <button type="button" :aria-pressed="leftView === 'image'" @click="leftView = 'image'; previewFailed = false">原典画像</button>
                  <button type="button" :aria-pressed="leftView === 'xml'" @click="leftView = 'xml'">生XML・ALTO</button>
                  <button v-if="referenceRevision" type="button" :aria-pressed="leftView === 'revision'" @click="leftView = 'revision'">選んだ校訂版</button>
                </div>

                <div v-if="leftView === 'ocr'" class="reading-body">
                  <h3 class="pane-sub">OCRの基礎結果（読み取り専用・変更されません）</h3>
                  <div class="pre-text reading-text">{{ textOfArtifact(selectedBase) }}</div>
                </div>

                <div v-else-if="leftView === 'image'" class="image-body">
                  <h3 class="pane-sub">原典ページの画像（原典の内容は変更されません）</h3>
                  <div class="flex flex-wrap items-center gap-2 mb-2">
                    <button type="button" :disabled="previewPages.indexOf(previewPage) <= 0" @click="changePreviewPage(-1)">前のページ</button>
                    <label>ページ
                      <select v-model.number="previewPage" @change="previewFailed = false">
                        <option v-for="p in previewPages" :key="p" :value="p">{{ p }}</option>
                      </select>
                    </label>
                    <button type="button" :disabled="previewPages.indexOf(previewPage) >= previewPages.length - 1" @click="changePreviewPage(1)">次のページ</button>
                  </div>
                  <p v-if="previewFailed" role="alert">原典画像を表示できませんでした。</p>
                  <img v-if="previewUrl && !previewFailed" :src="previewUrl" alt="原典ページの画像" class="original-image" @error="previewFailed = true">
                </div>

                <div v-else-if="leftView === 'xml'" class="xml-body">
                  <label class="xml-select">表示するXML
                    <select v-model="xmlKind">
                      <option value="alto">ALTO 4.4（正本候補）</option>
                      <option value="raw">生XML（NDLOCR-Lite出力）</option>
                    </select>
                  </label>
                  <div class="pre-text xml-text">{{ xmlKind === 'alto' ? altoXml : rawXml }}</div>
                </div>

                <div v-else class="reading-body">
                  <h3 class="pane-sub">校訂版（{{ referenceRevision ? formatTime(referenceRevision.createdAt) : '' }}・読み取り専用）</h3>
                  <div class="pre-text reading-text">{{ textOfArtifact(referenceRevision) }}</div>
                </div>
              </div>

              <div class="pane right-pane">
                <label for="editorial-text" class="editor-label">校訂する本文（改行や古い字はそのまま保存されます）</label>
                <textarea
                  id="editorial-text"
                  v-model="draftText"
                  class="editor-textarea"
                  rows="24"
                  :disabled="!canEditOnSource || saving"
                  spellcheck="false"
                />
                <p v-if="!canEditOnSource" class="muted">この史料を校訂・採用するには、研究者またはオーナー権限が必要です。</p>
                <div v-if="canEditOnSource" class="mt-3">
                  <button type="button" :disabled="saving" data-testid="save-button" @click="saveRevision">
                    {{ saving ? '保存中…' : '保存する' }}
                  </button>
                  <p v-if="saveMessage" class="save-status" role="status">{{ saveMessage }}</p>
                  <div v-if="saveError" class="mt-2">
                    <p role="alert">{{ saveError }}</p>
                    <button v-if="conflictHeadId !== null || saveError.includes('ほかの編集')" type="button" @click="reloadLatestHead">最新の校訂版を読み込む</button>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- 3. 正式採用 -->
          <section class="card" aria-labelledby="adopt-heading">
            <h2 id="adopt-heading">3. 正式な原文として採用する</h2>
            <p class="muted">
              採用すると新しい版（第{{ selectedSource.currentVersion + 1 }}版）が作られます。今の第{{ selectedSource.currentVersion }}版は上書きされず残ります。保存されていない編集中の内容は採用されません。
            </p>
            <template v-if="canEditOnSource">
              <label for="adopt-target" class="adopt-label">採用する校訂版</label>
              <select id="adopt-target" v-model="adoptTargetId" class="mb-3" @change="showAdoptConfirm = false">
                <option value="" disabled>校訂版を選んでください</option>
                <option v-for="v in versionsWithMeta" :key="v.id" :value="v.id" :disabled="v.adopted">
                  {{ formatTime(v.createdAt) }}{{ v.isHead ? '（最新の校訂）' : '' }}{{ v.adopted ? `（採用済み・第${v.adoptedVersion}版）` : '' }}
                </option>
              </select>

              <div v-if="!showAdoptConfirm">
                <button type="button" :disabled="!adoptTargetId" data-testid="adopt-open-button" @click="showAdoptConfirm = true">正式な原文として採用する</button>
              </div>
              <div v-else class="notice-box" role="group" aria-label="採用の確認">
                <p>
                  選んだ校訂版を正式な原文として採用します。採用すると第{{ selectedSource.currentVersion + 1 }}版が作成され、
                  現在の第{{ selectedSource.currentVersion }}版はそのまま残ります。
                </p>
                <div class="flex flex-wrap gap-2">
                  <button type="button" :disabled="adopting" data-testid="adopt-confirm-button" @click="confirmAdopt">{{ adopting ? '採用しています…' : '採用を確定する' }}</button>
                  <button type="button" :disabled="adopting" @click="showAdoptConfirm = false">やめる</button>
                </div>
              </div>
            </template>

            <p v-if="adoptMessage" class="save-status" role="status">{{ adoptMessage }}</p>
            <div v-if="adoptError">
              <p role="alert">{{ adoptError }}</p>
              <button type="button" @click="reloadLatestState">最新の状態に更新</button>
            </div>
          </section>
        </template>
      </template>
    </template>
  </main>
</template>

<style scoped>
.review-main {
  max-width: 84rem;
  padding: clamp(0.75rem, 3vw, 2.5rem);
  overflow-wrap: anywhere;
}

.source-title { margin-bottom: 0.25rem; }
.muted { color: var(--ink); opacity: 0.85; font-size: 0.95rem; }
.card, .notice-box {
  margin-block: 1rem;
  padding: clamp(0.85rem, 2.5vw, 1.5rem);
  border: 1px solid var(--rule);
  border-radius: 0.75rem;
  background: var(--surface);
}
.notice-box { border-color: var(--warning); }

.simple-list, .artifact-list, .history-list { list-style: none; padding: 0; margin: 0; }
.simple-list a { display: block; padding: 0.75rem 0; }
.artifact-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 1rem;
  padding: 0.65rem 0.5rem;
  border-bottom: 1px solid var(--rule);
}
.artifact-row.selected { background: var(--paper); }
.compare-check { display: inline-flex; align-items: center; gap: 0.3rem; min-height: 2.75rem; }
.artifact-meta { display: flex; flex-wrap: wrap; gap: 0.25rem 1rem; flex: 1 1 18rem; align-items: center; }
.badge {
  padding: 0.1rem 0.5rem;
  border: 1px solid var(--control-border);
  border-radius: 0.5rem;
  font-size: 0.85rem;
}

.editor-grid, .compare-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; }
.pane { min-width: 0; }
.pane-sub { font-size: 1rem; margin-block: 0.5rem; }
.switch-bar { margin-bottom: 0.5rem; }
.switch-bar button[aria-pressed="true"] { background: var(--paper); font-weight: 700; }

.pre-text {
  margin: 0;
  padding: 0.85rem;
  border: 1px solid var(--rule);
  border-radius: 0.5rem;
  background: var(--paper);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 42rem;
  overflow: auto;
}
.reading-text { font-family: var(--reading-font); font-size: clamp(1.0625rem, 1rem + 0.3vw, 1.25rem); line-height: 1.85; }
.xml-text { font-size: 0.85rem; font-family: monospace; }

.original-image {
  display: block;
  max-width: 100%;
  height: auto;
  border: 1px solid var(--rule);
  border-radius: 0.5rem;
  background: var(--paper);
}

.editor-label { display: block; font-weight: 700; margin-bottom: 0.4rem; }
.editor-textarea {
  box-sizing: border-box;
  width: 100%;
  padding: 0.75rem;
  border: 1px solid var(--control-border);
  border-radius: 0.5rem;
  background: var(--surface);
  color: var(--ink);
  font-family: var(--reading-font);
  font-size: clamp(1.0625rem, 1rem + 0.3vw, 1.25rem);
  line-height: 1.85;
  resize: vertical;
}
.editor-textarea:focus-visible, select:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.save-status { margin-top: 0.5rem; font-weight: 700; color: var(--ink); }
.status-text { margin: 0; font-weight: 700; }
.adopt-label { display: block; margin-bottom: 0.3rem; font-weight: 700; }
select { min-height: 2.75rem; max-width: 100%; border-radius: 0.5rem; padding-inline: 0.5rem; border: 1px solid var(--control-border); background: var(--surface); color: var(--ink); }
.xml-select { display: block; margin-bottom: 0.5rem; }

@media (min-width: 64rem) {
  .editor-grid { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .compare-grid { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
}
</style>
