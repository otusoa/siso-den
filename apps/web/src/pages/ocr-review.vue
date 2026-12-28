<script setup lang="ts">
import TranslationPanel from '../components/TranslationPanel.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from 'vue-router'
import { FetchError, ofetch } from 'ofetch'
import { CollapsibleContent, CollapsibleRoot, CollapsibleTrigger } from 'reka-ui'
import {
  artifactDetailDtoSchema,
  confirmEvaluationPreviewResponseSchema,
  editorialMarkSchema,
  evaluationInputPreviewSchema,
  evaluationPreviewIssuedDtoSchema,
  evaluationPreviewStatusDtoSchema,
  evaluationRunDetailDtoSchema,
  listArtifactsDtoSchema,
  listProviderProfilesDtoSchema,
  listSourcesDtoSchema,
  runDtoSchema,
} from '@siso-den/shared'
import type { ArtifactDetailDto, ArtifactDto, CreateEvaluationPreviewRequest, CreateEvaluationRunRequest, EditorialMark, EvaluationArtifactDetailDto, EvaluationFindingEntry, EvaluationPreviewIssuedDto, EvaluationRunDetailDto, ProviderProfilePublicDto, SourceDto } from '@siso-den/shared'
import OcrTypesetEditor from '../components/reader/OcrTypesetEditor.vue'
import OcrEvaluationHistory from '../components/reader/OcrEvaluationHistory.vue'
import OcrOriginalViewer from '../components/reader/OcrOriginalViewer.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import { computeGraphemeDiff } from '../utils/grapheme-diff'
import { buildRouteSeriesQuery, resolveRevisionSaveBase, routeSeriesChanged } from '../utils/phase-a-safety'
import { pickLatestAltoId } from '../utils/ocr-workflow'

type LeftView = 'ocr' | 'image' | 'xml' | 'revision'

const route = useRoute()
const router = useRouter()
const page = new AbortController()

const sources = ref<SourceDto[]>([])
const userRole = ref<string>()
const artifacts = ref<ArtifactDto[]>([])
const detail = ref<ArtifactDetailDto>()
const leftView = ref<LeftView>(route.query.evaluation ? 'image' : 'ocr')
const historyOpen = ref(false)
const artifactsOpen = ref(false)
const copyOcrConfirmOpen = ref(false)
const copyOcrButton = ref<HTMLButtonElement>()
let focusEditorAfterCopy = false
const xmlKind = ref<'alto' | 'raw'>('alto')
const leftOcrTypeset = ref(false)

const draftText = ref('')
const draftMarks = ref<EditorialMark[]>([])
const lastSavedText = ref('')
const lastSavedMarksKey = ref('[]')
const editorBaseVersionId = ref<string | null>(null)
// エディタに実際に読み込まれている基礎ALTOのID。URLの artifact と一致するときだけ保存を許可する（A-1）。
const editorBaseArtifactId = ref('')
const typesetEditor = ref<InstanceType<typeof OcrTypesetEditor>>()
const draftMarksKey = computed(() => JSON.stringify(draftMarks.value))
const dirty = computed(() => draftText.value !== lastSavedText.value || draftMarksKey.value !== lastSavedMarksKey.value)

function marksFromBody(body: Record<string, unknown>): EditorialMark[] {
  const parsed = editorialMarkSchema.array().safeParse(body.marks ?? [])
  return parsed.success ? parsed.data : []
}

function loadIntoEditor(text: string, marks: EditorialMark[]) {
  draftText.value = text
  draftMarks.value = [...marks]
  typesetEditor.value?.loadContent(text, marks)
}

// 差分表示（正本には保存せず表示時に計算・DB-I REV-08）
const compareViewMode = ref<'side' | 'unified'>('side')
const compareVertical = ref(false)
const draftDiffOpen = ref(false)
const draftDiffSource = ref<'ocr' | 'saved' | 'transfer'>('ocr')
const lastTransfer = ref<{ before: string; after: string }>()
const transferMessage = ref('')
const draftDiffVertical = ref(false)

const compareDiffParts = computed(() => compareItems.value.length === 2
  ? computeGraphemeDiff(textOfArtifact(compareItems.value[0]), textOfArtifact(compareItems.value[1]))
  : [])
const draftDiffBaseText = computed(() => draftDiffSource.value === 'ocr' ? textOfArtifact(selectedBase.value) : lastSavedText.value)
const draftDiffParts = computed(() => {
  if (!draftDiffOpen.value) return []
  if (draftDiffSource.value === 'transfer' && lastTransfer.value) {
    return computeGraphemeDiff(lastTransfer.value.before, lastTransfer.value.after)
  }
  return computeGraphemeDiff(draftDiffBaseText.value, draftText.value)
})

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
// 保存POSTと再取得がすべて終わる（savingがfalseになる）までは「保存済み」と表示しない
const editorStatusLabel = computed(() => {
  if (saving.value) return '保存中…'
  if (dirty.value) return '● 編集中（未保存の変更があります）'
  return '保存済みの状態です'
})
const adopting = ref(false)
const compareIds = ref<string[]>([])
const compareItems = ref<ArtifactDto[]>([])
const compareError = ref('')
const referenceRevision = ref<ArtifactDto>()
const pendingSwitch = ref<{ sourceId: number, baseId?: string } | null>(null)
const pendingRouteTargetFullPath = ref<string | null>(null)
let applyingRouteSelection = false
let allowRouteLeaveOnce = false
const leaveConfirmOpen = ref(false)
const pendingLeaveFullPath = ref<string | null>(null)
const revisionCopyConfirmOpen = ref(false)
const pendingRevisionCopyId = ref<string | null>(null)
const previewPage = ref(1)
const manualRegion = ref<{ kind: 'manual', page: number, rect: NonNullable<EvaluationFindingEntry['rect']> }>()
const mobilePane = ref<'evaluation' | 'original' | 'editor'>('evaluation')
const evaluationWidth = ref(21)
const editorWidth = ref(35)
const evaluationVisible = ref(true)
const editorVisible = ref(true)
const evaluationHistory = ref<InstanceType<typeof OcrEvaluationHistory>>()
const evaluationManifest = ref<EvaluationArtifactDetailDto['manifest']>()
const evaluationFindings = ref<EvaluationFindingEntry[]>([])
const selectedFinding = ref<EvaluationFindingEntry>()
const focusRequest = ref(0)
const editorGrid = ref<HTMLDivElement>()
let resizeStart: { side: 'evaluation' | 'editor', x: number, width: number, gridWidth: number, pointerId: number } | undefined

function resizePane(side: 'evaluation' | 'editor', width: number) {
  if (side === 'evaluation') evaluationWidth.value = Math.max(18, Math.min(30, width))
  else editorWidth.value = Math.max(26, Math.min(40, width))
}

function startPaneResize(event: PointerEvent, side: 'evaluation' | 'editor') {
  const gridWidth = editorGrid.value?.clientWidth
  if (event.button !== 0 || !gridWidth || resizeStart) return
  const handle = event.currentTarget as HTMLElement
  handle.setPointerCapture(event.pointerId)
  resizeStart = { side, x: event.clientX, width: side === 'evaluation' ? evaluationWidth.value : editorWidth.value, gridWidth, pointerId: event.pointerId }
}

function movePaneResize(event: PointerEvent) {
  if (resizeStart?.pointerId !== event.pointerId) return
  const { side, x, width, gridWidth } = resizeStart
  const delta = (event.clientX - x) / gridWidth * 100
  resizePane(side, width + (side === 'evaluation' ? delta : -delta))
}

function endPaneResize(event: PointerEvent) {
  if (resizeStart?.pointerId === event.pointerId) resizeStart = undefined
}

function resizePaneByKey(event: KeyboardEvent, side: 'evaluation' | 'editor') {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
  event.preventDefault()
  const delta = event.key === 'ArrowRight' ? 2 : -2
  resizePane(side, side === 'evaluation' ? evaluationWidth.value + delta : editorWidth.value - delta)
}

const sourceId = computed(() => {
  const raw = typeof route.query.id === 'string' ? Number(route.query.id) : NaN
  return Number.isInteger(raw) && raw > 0 ? raw : undefined
})
const selectedSource = computed(() => sources.value.find((s) => s.id === sourceId.value))
const selectedBaseId = computed(() => typeof route.query.artifact === 'string' ? route.query.artifact : undefined)

const selectedBase = computed(() => artifacts.value.find((a) => a.id === selectedBaseId.value && a.kind === 'ocr_alto'))
const baseAltos = computed(() => artifacts.value.filter((a) => a.kind === 'ocr_alto'))
// 現在エディタがどの校訂版（または基礎OCR）を基礎に編集中かの表示ラベル
const activeRevisionLabel = computed(() => {
  if (!editorBaseVersionId.value) return '基礎OCRの本文（校訂を保存すると新しい校訂版になります）'
  const found = versionsWithMeta.value.find(v => v.id === editorBaseVersionId.value)
  return found ? `${formatTime(found.createdAt)} の校訂版${found.isHead ? '（最新の校訂）' : ''}` : '校訂版を読み込み中'
})
const transferTargetLabel = computed(() =>
  typesetEditor.value?.transferTargetLabel ?? '校訂欄で挿入位置のカーソルを置くか、置換する文字列を選んでください')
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
  return `/api/sources/${selectedSource.value.id}/originals/${encodeURIComponent(fileId)}/preview?page=${previewPage.value}&basis=rendered_page_pixels`
})
const previewAlto = computed(() => {
  const pages: unknown[] = Array.isArray(selectedBase.value?.body.pages) ? selectedBase.value.body.pages : []
  for (const page of pages) {
    if (!page || typeof page !== 'object' || !('page' in page) || page.page !== previewPage.value) continue
    if ('width' in page && 'height' in page && 'renderScale' in page && typeof page.width === 'number'
      && typeof page.height === 'number' && typeof page.renderScale === 'number') {
      return { width: page.width, height: page.height, renderScale: page.renderScale }
    }
  }
})

const evaluationLine = ref('')
const evaluationLines = computed(() => {
  if (!altoXml.value) return []
  const xml = new DOMParser().parseFromString(altoXml.value, 'application/xml')
  return Array.from(xml.getElementsByTagNameNS('*', 'TextLine')).flatMap(line => {
    const id = line.getAttribute('ID')
    if (!id) return []
    const text = Array.from(line.getElementsByTagNameNS('*', 'String')).map(word => word.getAttribute('CONTENT')).filter(Boolean).join(' ')
    return [{ id, text }]
  })
})
const evaluationTarget = computed(() => evaluationLine.value
  ? { page: previewPage.value, lineId: evaluationLine.value }
  : manualRegion.value && { page: manualRegion.value.page, rect: manualRegion.value.rect })
const evaluationPreview = ref<{ request: CreateEvaluationRunRequest, regions: ReturnType<typeof evaluationInputPreviewSchema.parse>['regions'] }>()
const evaluationBusy = ref(false)
const evaluationMessage = ref('')
const evaluationStartUncertain = ref(false)
const evaluationRun = ref<EvaluationRunDetailDto>()
const evaluationRunError = ref('')
const evaluationCancelling = ref(false)
const evaluationCancelError = ref('')
const evaluationRunId = computed(() => typeof route.query.evaluation === 'string' ? route.query.evaluation : undefined)
const evaluationRunLabels = {
  pending: '実行待ち', running: '実行中', awaiting_review: '確認待ち', succeeded: '完了',
  failed: '失敗', cancelled: '取消済み', unknown: '到達不明',
}
const evaluationStatus = computed(() => evaluationRun.value?.failureCode === 'transfer_unknown'
  ? 'unknown' : evaluationRun.value?.run.status)
const evaluationRunActive = computed(() => evaluationStatus.value === 'pending' || evaluationStatus.value === 'running')
const pairedRaw = computed(() => artifacts.value.some(row => row.kind === 'ocr_raw'
  && row.runId === selectedBase.value?.runId && row.outputVersion === selectedBase.value?.outputVersion
  && row.originalFileId === selectedBase.value?.originalFileId
  && row.body.inputSha256 === selectedBase.value?.body.inputSha256))

watch([selectedBaseId, previewPage], () => { evaluationLine.value = '' })
watch(manualRegion, region => { if (region) evaluationLine.value = '' })
watch(evaluationTarget, () => { evaluationPreview.value = undefined; c2Preview.value = undefined })

// ---- C2 外部送信のPreview・明示同意・Confirm（C1のローカルモック経路とは独立。通信先はローカルstubのみ） ----
const c2Profiles = ref<ProviderProfilePublicDto[]>([])
const c2ProfileKey = ref('')
const c2Preview = ref<EvaluationPreviewIssuedDto>()
const c2ConsentChecked = ref(false)
const c2Busy = ref(false)
const c2ConfirmUncertain = ref(false)
const c2Message = ref('')

async function loadC2Profiles() {
  const raw = await ofetch('/api/provider-profiles', { retry: 0, cache: 'no-store' })
  const parsed = listProviderProfilesDtoSchema.parse(raw).profiles
  c2Profiles.value = parsed
  if (!c2ProfileKey.value || !parsed.some(p => p.profileKey === c2ProfileKey.value)) c2ProfileKey.value = parsed[0]?.profileKey ?? ''
}

async function previewC2ExternalTransfer() {
  const base = selectedBase.value
  if (!base?.runId || !evaluationTarget.value || c2Busy.value || !c2ProfileKey.value) return
  c2Busy.value = true
  c2Message.value = ''
  try {
    await loadC2Profiles()
    if (!c2ProfileKey.value) throw new Error('no_profile')
    const body: CreateEvaluationPreviewRequest = {
      inputVersion: base.outputVersion,
      ocrRunId: base.runId,
      altoArtifactId: base.id,
      profileKey: c2ProfileKey.value,
      purpose: 'ocr_evaluate',
      targets: [evaluationTarget.value],
      display: 'markers', paddingX: 24, paddingY: 12,
    }
    const raw = await ofetch(`/api/sources/${base.sourceId}/evaluation-previews`, { method: 'POST', body, retry: 0 })
    c2Preview.value = evaluationPreviewIssuedDtoSchema.parse(raw)
    c2ConsentChecked.value = false
    c2ConfirmUncertain.value = false
  } catch (error) {
    c2Preview.value = undefined
    c2Message.value = evaluationErrorMessage(error, '外部送信Previewを発行できませんでした。権利ルールとProvider Profileのowner登録を確認してください。')
  } finally {
    c2Busy.value = false
  }
}

async function confirmC2ExternalTransfer() {
  const pv = c2Preview.value
  if (!pv || !c2ConsentChecked.value || c2Busy.value || c2ConfirmUncertain.value) return
  c2Busy.value = true
  c2Message.value = ''
  try {
    const raw = await ofetch(`/api/evaluation-previews/${pv.previewId}/confirm`, {
      method: 'POST', body: { previewDigest: pv.previewDigest, consentAccepted: true }, retry: 0,
    })
    const res = confirmEvaluationPreviewResponseSchema.parse(raw)
    c2Preview.value = undefined
    c2ConsentChecked.value = false
    await router.replace({ query: { ...route.query, evaluation: res.runId } })
  } catch (error) {
    const rejected = error instanceof FetchError && (error.statusCode ?? 500) < 500
    c2ConfirmUncertain.value = !rejected
    c2Message.value = rejected
      ? evaluationErrorMessage(error, '同意・実行を確定できませんでした。')
      : '確定結果を確認できませんでした。POSTは再送せず、下の「GETで状態を確認する」で実行履歴を照合してください。'
  } finally {
    c2Busy.value = false
  }
}

async function checkC2PreviewStatus() {
  const pv = c2Preview.value
  if (!pv || c2Busy.value) return
  c2Busy.value = true
  try {
    const raw = await ofetch(`/api/evaluation-previews/${pv.previewId}`, { retry: 0, cache: 'no-store' })
    const st = evaluationPreviewStatusDtoSchema.parse(raw)
    if (st.consumed && st.consumedRunId) {
      c2Preview.value = undefined
      c2ConfirmUncertain.value = false
      await router.replace({ query: { ...route.query, evaluation: st.consumedRunId } })
    } else {
      c2ConfirmUncertain.value = false
      c2Message.value = st.consumed ? '同意は消費済みです。' : 'Previewはまだ消費されていません。期限を確認して再度同意してください。'
    }
  } catch {
    c2Message.value = '状態を取得できませんでした。通信が回復するまで再送せず待ってください。'
  } finally {
    c2Busy.value = false
  }
}
watch(selectedBaseId, () => {
  evaluationMessage.value = ''
  evaluationStartUncertain.value = false
})

async function previewEvaluation() {
  const base = selectedBase.value
  if (!base?.runId || !evaluationTarget.value || evaluationBusy.value || !pairedRaw.value) return
  const target = evaluationTarget.value
  const request = {
    inputVersion: base.outputVersion, originalFileId: base.originalFileId ?? undefined,
    ocrRunId: base.runId, altoArtifactId: base.id, display: 'markers', paddingX: 24, paddingY: 12,
    targets: [target],
  } satisfies CreateEvaluationRunRequest
  evaluationMessage.value = ''
  evaluationBusy.value = true
  try {
    const raw = await ofetch(`/api/sources/${base.sourceId}/evaluation-runs?preview=true`, { method: 'POST', body: request, retry: 0 })
    if (selectedBase.value?.id === base.id && evaluationTarget.value === target) {
      evaluationPreview.value = { request, regions: evaluationInputPreviewSchema.parse(raw).regions }
    }
  } catch (error) {
    if (selectedBase.value?.id === base.id) evaluationMessage.value = evaluationErrorMessage(error, '評価対象を確認できませんでした。')
  } finally {
    evaluationBusy.value = false
  }
}

function evaluationErrorMessage(error: unknown, fallback: string) {
  return error instanceof FetchError && typeof error.data?.error?.message === 'string' ? error.data.error.message : fallback
}

async function startEvaluation() {
  const base = selectedBase.value
  const request = evaluationPreview.value?.request
  if (!base || !request || request.altoArtifactId !== base.id || evaluationBusy.value || evaluationStartUncertain.value) return
  evaluationBusy.value = true
  evaluationMessage.value = ''
  try {
    const raw = await ofetch(`/api/sources/${base.sourceId}/evaluation-runs`, { method: 'POST', body: request, retry: 0 })
    const run = runDtoSchema.parse(raw)
    if (selectedBase.value?.id !== base.id) return
    evaluationPreview.value = undefined
    await router.replace({ query: { ...route.query, evaluation: run.id } })
  } catch (error) {
    if (selectedBase.value?.id !== base.id) return
    const rejected = error instanceof FetchError && (error.data?.error?.code === 'EVALUATION_BUDGET_UNAVAILABLE'
      || (error.statusCode && error.statusCode < 500))
    evaluationStartUncertain.value = !rejected
    evaluationMessage.value = evaluationStartUncertain.value
      ? '評価が受け付けられたか確認できません。再送せず、評価履歴から該当する実行を確認してください。'
      : evaluationErrorMessage(error, '評価を開始できませんでした。')
    if (evaluationStartUncertain.value) evaluationHistory.value?.refreshRun()
  } finally {
    evaluationBusy.value = false
  }
}

const retryEvaluationRun = ref(0)
watch([evaluationRunId, selectedBase, retryEvaluationRun], ([id, base], _, onCleanup) => {
  evaluationRun.value = undefined
  evaluationRunError.value = ''
  if (!id || !base?.runId) return
  const path = `/api/evaluations/runs/${encodeURIComponent(id)}`
  const query = { sourceId: base.sourceId, version: base.outputVersion, ocrRunId: base.runId }
  const request = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => { request.abort(); clearTimeout(timer) })
  async function poll() {
    try {
      const raw = await ofetch(path, { query, retry: 0, cache: 'no-store', signal: request.signal })
      const detail = evaluationRunDetailDtoSchema.parse(raw)
      if (request.signal.aborted) return
      evaluationRun.value = detail
      evaluationRunError.value = ''
      if (!evaluationRunActive.value) {
        evaluationHistory.value?.refreshRun(id)
        return
      }
    } catch (error) {
      if (request.signal.aborted) return
      if (error instanceof FetchError && [401, 403, 404].includes(error.statusCode ?? 0)) {
        evaluationRun.value = undefined
        evaluationRunError.value = 'このOCR成果の評価実行を取得できません。'
        return
      }
      evaluationRunError.value = '状態を取得できません。再取得しています。'
    }
    timer = setTimeout(() => { void poll() }, 1500)
  }
  void poll()
}, { immediate: true })
watch(evaluationRunId, id => {
  evaluationCancelError.value = ''
  if (id) {
    evaluationVisible.value = true
    mobilePane.value = 'evaluation'
  }
})

async function cancelEvaluation() {
  const id = evaluationRunId.value
  if (!id || !evaluationRunActive.value || evaluationCancelling.value) return
  evaluationCancelError.value = ''
  evaluationCancelling.value = true
  try {
    await ofetch(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST', retry: 0 })
  } catch (error) {
    if (evaluationRunId.value === id) evaluationCancelError.value = evaluationErrorMessage(error, '取消を確認できませんでした。')
  } finally {
    evaluationCancelling.value = false
    if (evaluationRunId.value === id) retryEvaluationRun.value++
  }
}

function updateEvaluationOverlay(manifest: typeof evaluationManifest.value, findings: EvaluationFindingEntry[], selected?: EvaluationFindingEntry) {
  evaluationManifest.value = manifest
  evaluationFindings.value = findings
  selectedFinding.value = selected
}

watch(selectedBaseId, () => {
  updateEvaluationOverlay(undefined, [])
  focusRequest.value = 0
})

function locateFinding(finding: EvaluationFindingEntry) {
  if (!previewPages.value.includes(finding.page)) return
  selectedFinding.value = finding
  leftView.value = 'image'
  mobilePane.value = 'original'
  previewPage.value = finding.page
  focusRequest.value++
}

function selectMarker(finding: EvaluationFindingEntry) {
  evaluationHistory.value?.selectFromImage(finding)
  evaluationVisible.value = true
  mobilePane.value = 'evaluation'
}

watch([previewUrl, () => selectedBase.value?.id, () => selectedBase.value?.body.inputSha256], () => {
  manualRegion.value = undefined
}, { flush: 'sync' })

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
  // 読み込み開始時点では保存先系列を未確定にし、本文取得・反映が完了するまで保存させない（CR-1）
  editorBaseArtifactId.value = ''
  copyOcrConfirmOpen.value = false
  saveMessage.value = ''
  saveError.value = ''
  lastTransfer.value = undefined
  transferMessage.value = ''
  if (draftDiffSource.value === 'transfer') draftDiffSource.value = 'ocr'
  adoptMessage.value = ''
  adoptError.value = ''
  conflictHeadId.value = null
  showAdoptConfirm.value = false
  referenceRevision.value = undefined
  compareItems.value = []
  compareIds.value = []
  const base = selectedBase.value
  if (!base || !detail.value) return
  leftView.value = base.originalFileId ? 'image' : 'ocr'
  previewPage.value = previewPages.value[0] ?? 1

  const headId = detail.value.editorial.headArtifactId
  adoptTargetId.value = headId ?? ''
  editorBaseVersionId.value = headId
  if (headId) {
    const raw = await ofetch(`/api/artifacts/${headId}`, { retry: 0, signal: page.signal })
    const headDto = artifactDetailDtoSchema.parse(raw).artifact
    if (headDto && typeof headDto.body.text === 'string') {
      loadIntoEditor(headDto.body.text, marksFromBody(headDto.body))
    } else {
      loadIntoEditor(textOfArtifact(base), [])
    }
  } else {
    loadIntoEditor(textOfArtifact(base), [])
  }
  lastSavedText.value = draftText.value
  lastSavedMarksKey.value = draftMarksKey.value
  // 本文・組版マーク・保存基準値の反映がすべて完了してから保存先系列IDを確定する
  editorBaseArtifactId.value = base.id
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
      // 明示的なURL指定（artifact）は尊重し、未指定のときだけ最新のOCR系列を初期選択にする（B-1）
      if (!selectedBaseId.value && baseAltos.value.length) {
        const defaultId = pickLatestAltoId(baseAltos.value)
        if (defaultId) {
          await router.replace({ path: '/ocr-review', query: { ...route.query, id: String(sourceId.value), artifact: defaultId } })
        }
      }
      await refreshDetail()
      // エディタコンポーネントが描画されてから内容を読み込む
      state.value = 'ready'
      await nextTick()
      await resetEditorForSeries()
    }
    state.value = 'ready'
  } catch (error) {
    if (page.signal.aborted) return
    if (await redirectIfUnauthorized(error)) return
    state.value = 'error'
  }
}

// URLの id / artifact が変わるとき、未保存の変更があるならURLを変える前にナビゲーション自体をキャンセルする（A-1・A-2）。
// これによりブラウザの戻る・進むでも、履歴エントリを壊さずURL＝エディタの系列一致を保つ。
onBeforeRouteUpdate((to, from) => {
  if (!routeSeriesChanged(to.query, from.query)) return true
  if (!dirty.value) return true
  pendingSwitch.value = {
    sourceId: typeof to.query.id === 'string' ? Number(to.query.id) : NaN,
    baseId: typeof to.query.artifact === 'string' ? to.query.artifact : undefined,
  }
  pendingRouteTargetFullPath.value = to.fullPath
  return false
})

// 原文閲覧への移動・グローバルナビゲーションなど、/ocr-review から別画面へ離れる場合も未保存本文を守る（A-2）。
onBeforeRouteLeave((to) => {
  if (!dirty.value || allowRouteLeaveOnce) {
    allowRouteLeaveOnce = false
    return true
  }
  pendingLeaveFullPath.value = to.fullPath
  leaveConfirmOpen.value = true
  return false
})

watch([() => route.query.id, () => route.query.artifact], async ([newSourceId, newBaseId], [oldSourceId, oldBaseId]) => {
  if (state.value !== 'ready' || applyingRouteSelection) return
  if (!routeSeriesChanged({ id: newSourceId, artifact: newBaseId }, { id: oldSourceId, artifact: oldBaseId })) return
  if (dirty.value) {
    // 防衛経路: 万一ガードを通ってURLが変わった場合でも、復元先は必ず watch が受け取った変更前の oldSourceId / oldBaseId を使う。
    // （sourceId.value や selectedBaseId.value は変更後の route.query から計算されるため復元先に使ってはいけない）
    pendingSwitch.value = { sourceId: Number(newSourceId), baseId: newBaseId as string | undefined }
    pendingRouteTargetFullPath.value = route.fullPath
    await router.replace({ path: route.path, query: buildRouteSeriesQuery(oldSourceId, oldBaseId) })
    return
  }
  await applyRouteSelection()
}, { flush: 'post' })

async function applyRouteSelection() {
  if (applyingRouteSelection) return
  applyingRouteSelection = true
  pendingSwitch.value = null
  pendingRouteTargetFullPath.value = null
  state.value = 'loading'
  try {
    await loadSources()
    await refreshArtifacts()
    await refreshDetail()
    state.value = 'ready'
    await nextTick()
    await resetEditorForSeries()
    state.value = 'ready'
  } catch (error) {
    if (await redirectIfUnauthorized(error)) return
    state.value = 'error'
  } finally {
    applyingRouteSelection = false
  }
}

function confirmDiscardSwitch() {
  lastSavedText.value = draftText.value // dirty をリセットして切り替えを許可
  lastSavedMarksKey.value = draftMarksKey.value
  applyRouteSelection()
}

function cancelDiscardSwitch() {
  // URLは変更前（＝エディタの系列）のままなので、状態をクリアするだけでURLとエディタが一致する
  pendingSwitch.value = null
  pendingRouteTargetFullPath.value = null
}

async function selectBaseArtifact(id: string) {
  if (id === selectedBaseId.value) return
  if (dirty.value) {
    const targetQuery = { id: String(sourceId.value), artifact: id }
    pendingSwitch.value = { sourceId: sourceId.value ?? 0, baseId: id }
    pendingRouteTargetFullPath.value = `/ocr-review?${new URLSearchParams(targetQuery).toString()}`
    return
  }
  await router.push({ path: '/ocr-review', query: { id: sourceId.value, artifact: id } })
}

async function confirmPendingSwitch() {
  const target = pendingSwitch.value
  if (!target) return
  const fullPath = pendingRouteTargetFullPath.value
    ?? `/ocr-review?${new URLSearchParams({ id: String(target.sourceId), ...(target.baseId ? { artifact: target.baseId } : {}) }).toString()}`
  lastSavedText.value = draftText.value
  lastSavedMarksKey.value = draftMarksKey.value
  pendingSwitch.value = null
  pendingRouteTargetFullPath.value = null
  if (route.fullPath === fullPath) {
    await applyRouteSelection()
    return
  }
  await router.push(fullPath)
}

async function confirmLeave() {
  const target = pendingLeaveFullPath.value
  leaveConfirmOpen.value = false
  pendingLeaveFullPath.value = null
  if (!target) return
  allowRouteLeaveOnce = true
  await router.push(target)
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
    historyOpen.value = false
  } catch (error) {
    if (await redirectIfUnauthorized(error)) return
    saveError.value = '校訂版を読み込めませんでした。'
  }
}

function copyOcrToEditor(confirmed = false) {
  if (!selectedBase.value || !canEditOnSource.value || saving.value) return
  const text = textOfArtifact(selectedBase.value)
  if (!text) return

  const hasChanges = draftText.value !== text || draftMarks.value.length > 0
  const hasContent = draftText.value.length > 0 || draftMarks.value.length > 0
  if (hasChanges && hasContent && !confirmed) {
    copyOcrConfirmOpen.value = true
    return
  }

  if (hasChanges) {
    loadIntoEditor(text, [])
    saveMessage.value = '基礎OCRの本文を編集欄に写しました。誤認識を訂正して保存してください。'
  }
  if (confirmed) focusEditorAfterCopy = true
  else typesetEditor.value?.focusEditor()
}

function restoreFocusAfterCopy(event: Event) {
  event.preventDefault()
  if (focusEditorAfterCopy) typesetEditor.value?.focusEditor()
  else copyOcrButton.value?.focus()
  focusEditorAfterCopy = false
}

function requestCopyRevisionToEditor(id: string) {
  saveError.value = ''
  if (dirty.value) {
    pendingRevisionCopyId.value = id
    revisionCopyConfirmOpen.value = true
    return
  }
  void applyRevisionCopyToEditor(id)
}

async function confirmCopyRevision() {
  const id = pendingRevisionCopyId.value
  revisionCopyConfirmOpen.value = false
  pendingRevisionCopyId.value = null
  if (id) await applyRevisionCopyToEditor(id)
}

async function applyRevisionCopyToEditor(id: string) {
  saveError.value = ''
  try {
    const raw = await ofetch(`/api/artifacts/${id}`, { retry: 0, signal: page.signal })
    const item = artifactDetailDtoSchema.parse(raw).artifact
    if (typeof item.body.text === 'string') {
      loadIntoEditor(item.body.text, marksFromBody(item.body))
      saveMessage.value = '選んだ校訂版の本文を編集欄に写しました（保存すると現在の最新版から新しい版として保存されます）。'
      historyOpen.value = false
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

async function transferCandidate(candidate: string) {
  if (!canEditOnSource.value || saving.value) return
  // 評価コンポーネント側のボタン制御とは別に、受け手側でも非モックが確認できるまで転記を拒否する（A-3）
  if (evaluationHistory.value?.canTransferFromResult !== true) {
    transferMessage.value = 'モック評価または出所を確認できない評価の候補は校訂欄へ転記できません。'
    return
  }
  const result = typesetEditor.value?.transferCandidate(candidate)
  if (!result || 'error' in result) {
    transferMessage.value = result?.error ?? '校訂欄を開いて転記先を選択してください。'
    return
  }
  lastTransfer.value = result
  transferMessage.value = `読み候補を校訂欄に転記しました。${result.mode === 'insert' ? '（挿入：カーソル位置）' : '（置換：選択範囲）'}`
  draftDiffSource.value = 'transfer'
  draftDiffOpen.value = true
  mobilePane.value = 'editor'
  editorVisible.value = true
  await nextTick()
  typesetEditor.value?.focusEditor(false)
}

async function saveRevision() {
  if (saving.value || !canEditOnSource.value) return
  const saveTarget = resolveRevisionSaveBase({
    editorBaseArtifactId: editorBaseArtifactId.value,
    routeBaseArtifactId: selectedBaseId.value,
  })
  if (!saveTarget.ok) {
    saveError.value = saveTarget.reason
    return
  }
  saving.value = true
  saveError.value = ''
  saveMessage.value = ''
  conflictHeadId.value = null
  try {
    const raw = await ofetch(`/api/artifacts/${saveTarget.targetBaseArtifactId}/revisions`, {
      method: 'POST',
      retry: 0,
      signal: page.signal,
      body: { text: draftText.value, baseVersionId: editorBaseVersionId.value, marks: draftMarks.value },
    })
    const created = (raw as { artifact: ArtifactDto }).artifact
    lastSavedText.value = draftText.value
    lastSavedMarksKey.value = draftMarksKey.value
    editorBaseVersionId.value = created.id
    try {
      await refreshArtifacts()
      await refreshDetail()
    } catch {
      // 保存自体は成功しているため、一覧の再読み込み失敗で保存結果を消さない
    }
    // 選択肢が存在するようになってから値を入れる（select の v-model 表示同期を確実にする）
    selectAdoptCandidate(created.id)
    saveMessage.value = `保存済み（${formatTime(created.createdAt)} に新しい校訂版として保存しました）`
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
  if (!adoptTargetId.value || !selectedSource.value || adopting.value || saving.value) return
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
  }
}

// ブラウザの再読み込み・タブを閉じる操作にも未保存警告を出す（A-2）
function handleBeforeUnload(event: BeforeUnloadEvent) {
  if (!dirty.value) return
  event.preventDefault()
  event.returnValue = ''
}

onMounted(loadInitial)
onMounted(() => { void loadC2Profiles().catch(() => {}) })
onMounted(() => window.addEventListener('beforeunload', handleBeforeUnload))
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', handleBeforeUnload)
  page.abort()
})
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
            <div v-if="selectedBase" class="series-summary" data-testid="active-series-summary">
              <p>
                <strong>選択中のOCR系列:</strong>
                出力 第{{ selectedBase.outputVersion }}版 · {{ sourceRangeLabel(selectedBase) }} · {{ formatTime(selectedBase.createdAt) }} 作成
                （全 {{ baseAltos.length }} 系列中。切り替えは「OCR成果を切り替える・比較する」から）
              </p>
              <p><strong>編集の基礎になっている校訂:</strong> {{ activeRevisionLabel }}</p>
            </div>
          </div>
        </div>

        <div v-if="pendingSwitch" class="notice-box" role="alert">
          <p>未保存の編集があります。別のOCR成果へ切り替えると、入力中の変更は失われます。</p>
          <div class="flex flex-wrap gap-2">
            <button type="button" @click="confirmPendingSwitch">変更を破棄して切り替える</button>
            <button type="button" @click="cancelDiscardSwitch">このまま編集を続ける</button>
          </div>
        </div>

        <TranslationPanel v-if="canEditOnSource" :key="selectedSource.id" :source-id="selectedSource.id" />
        <CollapsibleRoot v-model:open="artifactsOpen" as="section" class="card disclosure">
          <h2 class="disclosure-heading">
            <CollapsibleTrigger type="button">{{ artifactsOpen ? 'OCR成果の一覧を閉じる' : 'OCR成果を切り替える・比較する' }}</CollapsibleTrigger>
            <span v-if="selectedBase" class="muted">校訂対象 {{ sourceRangeLabel(selectedBase) }} · {{ formatTime(selectedBase.createdAt) }}</span>
          </h2>
          <CollapsibleContent>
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

          <div v-if="compareItems.length === 2" class="compare-area ocr-typeset">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <h3>選んだ2件の比較</h3>
              <div class="flex flex-wrap gap-2">
                <button type="button" :aria-pressed="compareViewMode === 'side'" @click="compareViewMode = 'side'">左右に並べる</button>
                <button type="button" :aria-pressed="compareViewMode === 'unified'" data-testid="compare-diff-toggle" @click="compareViewMode = 'unified'">差分を強調して見る</button>
                <button v-if="compareViewMode === 'unified'" type="button" :aria-pressed="compareVertical" @click="compareVertical = !compareVertical">
                  {{ compareVertical ? '差分を横書きにする' : '差分を縦書きにする' }}
                </button>
                <button type="button" @click="compareItems = []; compareViewMode = 'side'">比較を閉じる</button>
              </div>
            </div>
            <p v-if="compareViewMode === 'unified'" class="muted diff-legend">
              左（{{ kindLabel(compareItems[0]!) }}）をもとに、<del>削除された部分</del> と <ins>追加・書き換えられた部分</ins> を書記素単位で示しています（旧字・IVSを途中で切りません）。差分は保存されません。
            </p>
            <div v-if="compareViewMode === 'unified'" class="diff-content" :class="{ vertical: compareVertical }" data-testid="compare-diff-content"><template v-for="(part, i) in compareDiffParts" :key="i"><del v-if="part.type === 'remove'">{{ part.text }}</del><ins v-else-if="part.type === 'add'">{{ part.text }}</ins><span v-else>{{ part.text }}</span></template></div>
            <div v-else class="compare-grid">
              <div v-for="(item, index) in compareItems" :key="item.id" class="pane">
                <h4>{{ index === 0 ? 'A' : 'B' }}: {{ kindLabel(item) }}（{{ formatTime(item.createdAt) }}）</h4>
                <div v-if="item.kind === 'ocr_raw'" class="pre-text xml-text">{{ rawXmlOf(item) }}</div>
                <div v-else class="pre-text">{{ textOfArtifact(item) }}</div>
              </div>
            </div>
          </div>
          </CollapsibleContent>
        </CollapsibleRoot>

        <template v-if="selectedBase && detail">
          <!-- 校訂履歴（直線の系統） -->
          <CollapsibleRoot v-model:open="historyOpen" as="section" class="card disclosure" aria-labelledby="history-heading">
            <h2 id="history-heading" class="disclosure-heading">
              <CollapsibleTrigger type="button">{{ historyOpen ? '校訂の履歴を閉じる' : '校訂の履歴' }}（{{ versionsWithMeta.length }}件）</CollapsibleTrigger>
            </h2>
            <CollapsibleContent>
            <p v-if="!versionsWithMeta.length" class="muted">校訂を保存すると、ここに履歴が表示されます。</p>
            <ul v-else class="history-list">
              <li v-for="v in [...versionsWithMeta].reverse()" :key="v.id" class="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {{ formatTime(v.createdAt) }}
                  <strong v-if="v.isHead">（最新の校訂）</strong>
                  <span v-if="v.adoptedVersion">（採用済み・第{{ v.adoptedVersion }}版）</span>
                </span>
                <span class="flex flex-wrap gap-2">
                  <button type="button" @click="showRevisionOnLeft(v.id)">参照欄に表示</button>
                  <button v-if="canEditOnSource" type="button" @click="requestCopyRevisionToEditor(v.id)">編集欄に写す</button>
                  <button v-if="!v.adopted" type="button" @click="selectAdoptCandidate(v.id); showAdoptConfirm = true">{{ v.isHead ? 'この版を採用へ進める' : 'この版を採用候補にする' }}</button>
                </span>
              </li>
            </ul>
            </CollapsibleContent>
          </CollapsibleRoot>

          <!-- 2. 校訂エリア -->
          <section class="card" aria-labelledby="edit-heading">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h2 id="edit-heading">本文を校訂する</h2>
              <p class="status-text" role="status">{{ editorStatusLabel }}</p>
            </div>

            <div class="mobile-panes" role="group" aria-label="作業領域">
              <button type="button" :aria-pressed="mobilePane === 'evaluation'" @click="mobilePane = 'evaluation'">評価</button>
              <button type="button" :aria-pressed="mobilePane === 'original'" @click="mobilePane = 'original'">原典・OCR</button>
              <button type="button" :aria-pressed="mobilePane === 'editor'" @click="mobilePane = 'editor'">校訂</button>
            </div>
            <div class="desktop-pane-controls">
              <label><input v-model="evaluationVisible" type="checkbox"> 評価を表示</label>
              <label><input v-model="editorVisible" type="checkbox"> 校訂を表示</label>
            </div>
            <p class="transfer-target" data-testid="transfer-target-label">{{ transferTargetLabel }}</p>
            <p v-if="transferMessage" class="save-status" role="status">{{ transferMessage }}</p>
            <div
              ref="editorGrid" class="editor-grid" :data-mobile-pane="mobilePane"
              :class="{ 'hide-evaluation': !evaluationVisible, 'hide-editor': !editorVisible }"
              :style="{ '--evaluation-width': evaluationWidth + '%', '--editor-width': editorWidth + '%' }"
            >
              <div class="pane evaluation-pane">
                <section v-if="evaluationRunId" aria-label="評価の実行状態">
                  <h2>実行履歴の詳細</h2>
                  <p v-if="evaluationRunError" role="alert">{{ evaluationRunError }}</p>
                  <p v-if="evaluationCancelError" role="alert">{{ evaluationCancelError }}</p>
                  <p v-if="evaluationStatus" role="status">{{ evaluationRunLabels[evaluationStatus] }}</p>
                  <p v-else-if="!evaluationRunError" role="status">実行状態を取得中です。</p>
                  <template v-if="evaluationRun">
                    <p v-if="evaluationRun.failureCode">結果コード {{ evaluationRun.failureCode }}</p>
                    <p v-else-if="evaluationStatus === 'cancelled'">取消操作により実行を終了しました。</p>
                    <p v-if="evaluationStatus === 'unknown'">この実行は自動で再開されません。</p>
                    <button v-if="evaluationRunActive && canEditOnSource" type="button" :disabled="evaluationCancelling" @click="cancelEvaluation">評価を取り消す</button>
                    <ul v-if="evaluationRun.attempts.length">
                      <li v-for="attempt in evaluationRun.attempts" :key="attempt.id">
                        試行 {{ attempt.seq }} · {{ attempt.provider }} · {{ attempt.outcome }} · Usage {{ attempt.usageUnits }} · 費用記録 {{ attempt.costCents }} セント
                      </li>
                    </ul>
                  </template>
                  <RouterLink :to="{ query: { ...$route.query, evaluation: undefined } }">実行履歴の詳細を閉じる</RouterLink>
                </section>
                <OcrEvaluationHistory
                  :can-review="canEditOnSource"
                  v-if="selectedBase.runId && selectedBase.sourceId === sourceId"
                  :key="selectedBase.id" ref="evaluationHistory" :source-id="selectedBase.sourceId" :version="selectedBase.outputVersion"
                  :ocr-run-id="selectedBase.runId" :alto-artifact-id="selectedBase.id"
                  @overlay="updateEvaluationOverlay" @locate="locateFinding" @transfer="transferCandidate"
                />
                <div
                  class="pane-edge evaluation-edge" role="separator" aria-orientation="vertical" aria-label="評価欄の幅"
                  tabindex="0" :aria-valuenow="Math.round(evaluationWidth)" aria-valuemin="18" aria-valuemax="30"
                  @pointerdown.prevent="startPaneResize($event, 'evaluation')" @pointermove="movePaneResize"
                  @pointerup="endPaneResize" @pointercancel="endPaneResize" @lostpointercapture="endPaneResize"
                  @keydown="resizePaneByKey($event, 'evaluation')"
                />
              </div>
              <div class="pane left-pane">
                <div class="reference-heading flex items-center justify-between flex-wrap gap-2">
                  <h3 class="pane-sub">参照欄</h3>
                  <button v-if="leftView === 'ocr'" type="button" :aria-pressed="leftOcrTypeset" @click="leftOcrTypeset = !leftOcrTypeset">
                    {{ leftOcrTypeset ? '横書きで表示' : '縦書きで表示' }}
                  </button>
                </div>
                <div class="switch-bar flex flex-wrap gap-2" role="group" aria-label="参照欄の表示切替">
                  <button type="button" :aria-pressed="leftView === 'ocr'" @click="leftView = 'ocr'">OCRの基礎結果</button>
                  <button type="button" :aria-pressed="leftView === 'image'" @click="leftView = 'image'">原典画像</button>
                  <button type="button" :aria-pressed="leftView === 'xml'" @click="leftView = 'xml'">生XML・ALTO</button>
                  <button v-if="referenceRevision" type="button" :aria-pressed="leftView === 'revision'" @click="leftView = 'revision'">選んだ校訂版</button>
                  <button v-if="leftView === 'ocr' && canEditOnSource && textOfArtifact(selectedBase)" ref="copyOcrButton" class="copy-ocr" type="button" :disabled="saving" @click="copyOcrToEditor()">OCR本文を編集欄に写す →</button>
                </div>
                <ConfirmDialog
                  v-model:open="copyOcrConfirmOpen"
                  title="編集欄をOCR本文に置き換えますか？"
                  description="編集欄の本文と注釈が置き換わります。保存済みの校訂版は履歴から開けます。"
                  confirm-label="置き換える"
                  @confirm="copyOcrToEditor(true)"
                  @close-auto-focus="restoreFocusAfterCopy"
                />

                <div v-if="leftView === 'ocr'" class="reading-body">
                  <div class="pre-text reading-text" :class="{ 'vertical-reading': leftOcrTypeset }">{{ textOfArtifact(selectedBase) }}</div>
                </div>

                <div v-show="leftView === 'image'" class="image-body">
                  <h3 class="pane-sub">原典ページの画像</h3>
                  <div class="flex flex-wrap items-center gap-2 mb-2">
                    <button type="button" :disabled="previewPages.indexOf(previewPage) <= 0" @click="changePreviewPage(-1)">前のページ</button>
                    <label>ページ
                      <select v-model.number="previewPage">
                        <option v-for="p in previewPages" :key="p" :value="p">{{ p }}</option>
                      </select>
                    </label>
                    <button type="button" :disabled="previewPages.indexOf(previewPage) >= previewPages.length - 1" @click="changePreviewPage(1)">次のページ</button>
                  </div>
                  <p v-if="manualRegion" role="status" data-testid="manual-region">
                    手動選択 · {{ manualRegion.page }}ページ · {{ manualRegion.rect.join(', ') }} px
                  </p>
                  <OcrOriginalViewer
                    v-model:manual-region="manualRegion"
                    v-if="previewUrl" :key="selectedBase.id + ':' + previewUrl" :url="previewUrl" :page="previewPage"
                    :original-sha256="typeof selectedBase.body.inputSha256 === 'string' ? selectedBase.body.inputSha256 : undefined"
                    :alto="previewAlto" :manifest="evaluationManifest" :findings="evaluationFindings"
                    :selected="selectedFinding" :focus-request="focusRequest" :can-select="canEditOnSource"
                    @marker="selectMarker"
                  />
                  <p v-else>原典画像の情報がありません。</p>
                  <section v-if="canEditOnSource && pairedRaw" aria-label="OCR評価の開始">
                    <label v-if="evaluationLines.length">
                      ALTO行
                      <select v-model="evaluationLine" :disabled="evaluationBusy">
                        <option value="">原典上の矩形を使う</option>
                        <option v-for="line in evaluationLines" :key="line.id" :value="line.id">{{ line.id }} {{ line.text }}</option>
                      </select>
                    </label>
                    <button type="button" :disabled="!evaluationTarget || evaluationBusy || evaluationStartUncertain" @click="previewEvaluation">評価対象を確認する</button>
                    <p v-if="evaluationBusy" role="status">評価入力を準備しています。</p>
                    <p v-if="evaluationMessage" role="alert">{{ evaluationMessage }}</p>
                    <div v-if="evaluationPreview" role="region" aria-label="評価開始前の確認">
                      <h3>評価開始前の確認</h3>
                      <p>ローカルモックで評価します。</p>
                      <ul>
                        <li v-for="region in evaluationPreview.regions" :key="region.id">
                          {{ region.page }}ページ · {{ region.rect.join(', ') }} px
                          <p>{{ region.text || '対象領域にOCR文字列がありません。' }}</p>
                        </li>
                      </ul>
                      <button type="button" :disabled="evaluationBusy || evaluationStartUncertain" @click="startEvaluation">評価を開始する</button>
                      <button type="button" :disabled="evaluationBusy" @click="evaluationPreview = undefined">選択に戻る</button>
                    </div>

                    <div class="mt-3 border-t pt-3" aria-label="外部送信の安全確認（C2）">
                      <h3>C2 外部送信のPreview・同意（ローカルstub専用）</h3>
                      <p class="muted">実Providerへは送信しません。権利・Provider条件・予算を確認し、15分間有効なPreviewにのみ同意します。</p>
                      <label>送信先Profile
                        <select v-model="c2ProfileKey" :disabled="c2Busy" data-testid="c2-profile-select">
                          <option v-for="p in c2Profiles" :key="p.profileKey" :value="p.profileKey">{{ p.profileKey }}（{{ p.finalProviderId }} / {{ p.modelId }}）</option>
                        </select>
                      </label>
                      <p v-if="!c2Profiles.length" class="muted">登録済みのProvider Profileがありません。owner登録を確認してください。</p>
                      <button type="button" :disabled="!evaluationTarget || c2Busy || c2ConfirmUncertain" data-testid="c2-preview-button" @click="previewC2ExternalTransfer">外部送信のPreviewを作成</button>
                      <div v-if="c2Preview" role="region" aria-label="C2外部送信Previewの確認" data-testid="c2-preview-panel" class="mt-2">
                        <h4>送信内容と同意（{{ new Date(c2Preview.expiresAt).toLocaleTimeString() }} まで）</h4>
                        <p>送信先: Gateway {{ c2Preview.display.gatewayId || 'なし' }} / 最終 {{ c2Preview.display.finalProviderId }} · モデル {{ c2Preview.display.modelId }}</p>
                        <p>目的: {{ c2Preview.display.purpose }} · 見積 {{ c2Preview.display.estimatedCostCents }} セント（1回上限 {{ c2Preview.display.maxRequestCents }} セント） · 権利版 {{ c2Preview.display.rightsRevisionCount }} 件 · Profile版 {{ c2Preview.display.profileRevisionNo }}</p>
                        <ul>
                          <li v-for="region in c2Preview.display.regions" :key="region.id">
                            {{ region.page }}ページ · {{ region.rect.join(', ') }} px
                            <p>{{ region.text || '対象領域にOCR文字列がありません。' }}</p>
                          </li>
                        </ul>
                        <label class="block my-2">
                          <input v-model="c2ConsentChecked" type="checkbox" data-testid="c2-consent-checkbox" :disabled="c2Busy || c2ConfirmUncertain" />
                          上記の送信先・範囲・目的・費用見積に同意します（1回限り有効）
                        </label>
                        <button type="button" :disabled="c2Busy || !c2ConsentChecked || c2ConfirmUncertain" data-testid="c2-confirm-button" @click="confirmC2ExternalTransfer">同意して実行する</button>
                        <button type="button" :disabled="c2Busy" @click="c2Preview = undefined">取り消す</button>
                        <div v-if="c2ConfirmUncertain" class="mt-2">
                          <button type="button" :disabled="c2Busy" data-testid="c2-check-status" @click="checkC2PreviewStatus">GETで状態を確認する</button>
                        </div>
                      </div>
                      <p v-if="c2Message" role="status" data-testid="c2-message">{{ c2Message }}</p>
                    </div>
                  </section>
                </div>

                <div v-if="leftView === 'xml'" class="xml-body">
                  <label class="xml-select">表示するXML
                    <select v-model="xmlKind">
                      <option value="alto">ALTO 4.4（正本候補）</option>
                      <option value="raw">生XML（NDLOCR-Lite出力）</option>
                    </select>
                  </label>
                  <div class="pre-text xml-text">{{ xmlKind === 'alto' ? altoXml : rawXml }}</div>
                </div>

                <div v-else-if="leftView === 'revision'" class="reading-body">
                  <h3 class="pane-sub">校訂版（{{ referenceRevision ? formatTime(referenceRevision.createdAt) : '' }}・読み取り専用）</h3>
                  <div class="pre-text reading-text">{{ textOfArtifact(referenceRevision) }}</div>
                </div>
              </div>

              <div class="pane right-pane">
                <div
                  class="pane-edge editor-edge" role="separator" aria-orientation="vertical" aria-label="校訂欄の幅"
                  tabindex="0" :aria-valuenow="Math.round(editorWidth)" aria-valuemin="26" aria-valuemax="40"
                  @pointerdown.prevent="startPaneResize($event, 'editor')" @pointermove="movePaneResize"
                  @pointerup="endPaneResize" @pointercancel="endPaneResize" @lostpointercapture="endPaneResize"
                  @keydown="resizePaneByKey($event, 'editor')"
                />
                <OcrTypesetEditor
                  ref="typesetEditor"
                  v-model:text="draftText"
                  v-model:marks="draftMarks"
                  :can-edit="canEditOnSource"
                  :saving="saving"
                >
                  <template #actions>
                    <div v-if="canEditOnSource" class="save-actions">
                      <button class="save-primary" type="button" :disabled="saving || !dirty || !editorBaseArtifactId" data-testid="save-button" @click="saveRevision">
                        {{ saving ? '保存中…' : '保存する' }}
                      </button>
                      <p v-if="saveMessage" class="save-status" role="status">{{ saveMessage }}</p>
                      <div v-if="saveError">
                        <p role="alert">{{ saveError }}</p>
                        <button v-if="conflictHeadId !== null || saveError.includes('ほかの編集')" type="button" @click="reloadLatestHead">最新の校訂版を読み込む</button>
                      </div>
                    </div>
                  </template>
                </OcrTypesetEditor>
                <p v-if="!canEditOnSource" class="muted">この史料を校訂・採用するには、研究者またはオーナー権限が必要です。</p>

                <!-- 差分表示（書記素単位・縦書き切替・保存正本にしない） -->
                <div class="draft-diff">
                  <button type="button" :aria-expanded="draftDiffOpen" data-testid="draft-diff-open" @click="draftDiffOpen = !draftDiffOpen">
                    {{ draftDiffOpen ? '差分を閉じる' : '本文の差分を見る' }}
                  </button>
                  <div v-if="draftDiffOpen" class="draft-diff-body ocr-typeset">
                    <div class="flex flex-wrap items-center gap-2 my-2">
                      <button type="button" :aria-pressed="draftDiffSource === 'ocr'" @click="draftDiffSource = 'ocr'">基礎OCRとの違い</button>
                      <button type="button" :aria-pressed="draftDiffSource === 'saved'" @click="draftDiffSource = 'saved'">前回保存時からの変更</button>
                      <button v-if="lastTransfer" type="button" :aria-pressed="draftDiffSource === 'transfer'" @click="draftDiffSource = 'transfer'">直近の転記前後</button>
                      <button type="button" :aria-pressed="draftDiffVertical" @click="draftDiffVertical = !draftDiffVertical">{{ draftDiffVertical ? '横書きで見る' : '縦書きで見る' }}</button>
                    </div>
                    <div class="diff-content" :class="{ vertical: draftDiffVertical }" data-testid="draft-diff-content"><template v-for="(part, i) in draftDiffParts" :key="i"><del v-if="part.type === 'remove'">{{ part.text }}</del><ins v-else-if="part.type === 'add'">{{ part.text }}</ins><span v-else>{{ part.text }}</span></template></div>
                  </div>
                </div>

              </div>
            </div>
          </section>

          <!-- 3. 正式採用 -->
          <section class="card" aria-labelledby="adopt-heading">
            <h2 id="adopt-heading">正式な原文として採用する</h2>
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
                <button type="button" :disabled="!adoptTargetId || saving" data-testid="adopt-open-button" @click="showAdoptConfirm = true">正式な原文として採用する</button>
              </div>
              <div v-else class="notice-box" role="group" aria-label="採用の確認">
                <p>
                  選んだ校訂版を正式な原文として採用します。採用すると第{{ selectedSource.currentVersion + 1 }}版が作成され、
                  現在の第{{ selectedSource.currentVersion }}版はそのまま残ります。
                </p>
                <div class="flex flex-wrap gap-2">
                  <button type="button" :disabled="adopting || saving" data-testid="adopt-confirm-button" @click="confirmAdopt">{{ adopting ? '採用しています…' : '採用を確定する' }}</button>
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
    <ConfirmDialog
      v-model:open="leaveConfirmOpen"
      title="未保存の編集を破棄して移動しますか？"
      description="校訂欄の本文または注釈に未保存の変更があります。このまま移動すると、保存されていない編集内容は失われます（すでに保存した校訂版は履歴に残っています）。"
      confirm-label="変更を破棄して移動する"
      @confirm="confirmLeave"
    />
    <ConfirmDialog
      v-model:open="revisionCopyConfirmOpen"
      title="未保存の編集を上書きしますか？"
      description="校訂欄には未保存の変更があります。選んだ校訂版を編集欄に写すと、現在の未保存の変更は失われます。"
      confirm-label="未保存の変更を置き換える"
      @confirm="confirmCopyRevision"
    />
  </main>
</template>

<style scoped>
.card.disclosure { padding-block: 0.65rem; }
.disclosure-heading {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.5rem 1rem;
  margin: 0;
  font-size: 1rem;
}
.disclosure-heading .muted { font-size: 0.85rem; font-weight: normal; }
.disclosure [data-state="open"] > .artifact-list,
.disclosure [data-state="open"] > .history-list { margin-top: 0.5rem; max-height: 20rem; overflow: auto; }
.history-list li { padding-block: 0.4rem; }
.save-actions { margin-top: 0.75rem; }
.review-main button { min-height: 2rem; padding: 0.2rem 0.45rem; font-size: 0.85rem; }
.save-actions .save-primary { background: var(--ink); color: var(--surface); font-weight: 700; padding-inline: 0.75rem; }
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
.editor-grid { --ocr-pane-height: 26rem; }
.pane { min-width: 0; }
.pane-sub { font-size: 1rem; margin-block: 0.5rem; }
.reference-heading { min-height: 2rem; margin-bottom: 0.35rem; }
.reference-heading .pane-sub { margin: 0; }
.switch-bar { margin-bottom: 0.35rem; gap: 0.25rem; }
.switch-bar button[aria-pressed="true"] { background: var(--paper); font-weight: 700; }
.switch-bar .copy-ocr { font-weight: 700; background: var(--paper); }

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
.reading-body .reading-text { box-sizing: border-box; height: var(--ocr-pane-height); }
.xml-text { font-size: 0.85rem; font-family: monospace; }

.mobile-panes, .desktop-pane-controls { display: flex; flex-wrap: wrap; gap: 0.6rem; margin-block: 0.65rem; }
.desktop-pane-controls { display: none; }
.pane-edge { display: none; }
.mobile-panes button[aria-pressed='true'] { background: var(--paper); font-weight: 700; }

select:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.save-status { margin-top: 0.5rem; font-weight: 700; color: var(--ink); }
.series-summary { margin-top: 0.5rem; padding: 0.5rem 0.75rem; border-left: 3px solid var(--accent); background: var(--paper); }
.series-summary p { margin: 0.15rem 0; font-size: 0.9rem; }
.transfer-target { margin: 0.35rem 0 0; font-size: 0.85rem; font-weight: 600; }
.status-text { margin: 0; font-weight: 700; }
.adopt-label { display: block; margin-bottom: 0.3rem; font-weight: 700; }
select { min-height: 2.75rem; max-width: 100%; border-radius: 0.5rem; padding-inline: 0.5rem; border: 1px solid var(--control-border); background: var(--surface); color: var(--ink); }
.xml-select { display: block; margin-bottom: 0.5rem; }

@media (min-width: 64rem) {
  .compare-grid { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
}

@media (min-width: 72rem) {
  .editor-grid { grid-template-columns: minmax(0, var(--evaluation-width)) minmax(0, 1fr) minmax(0, var(--editor-width)); }
  .editor-grid.hide-evaluation { grid-template-columns: minmax(0, 1fr) minmax(0, var(--editor-width)); }
  .editor-grid.hide-editor { grid-template-columns: minmax(0, var(--evaluation-width)) minmax(0, 1fr); }
  .editor-grid.hide-evaluation.hide-editor { grid-template-columns: minmax(0, 1fr); }
  .hide-evaluation > .evaluation-pane, .hide-editor > .right-pane, .mobile-panes { display: none; }
  .desktop-pane-controls { display: flex; }
  .evaluation-pane, .right-pane { position: relative; }
  .pane-edge {
    display: block;
    position: absolute;
    inset-block: 0;
    width: 1rem;
    cursor: col-resize;
    touch-action: none;
    z-index: 1;
  }
  .evaluation-edge { inset-inline-end: -1rem; }
  .editor-edge { inset-inline-start: -1rem; }
  .pane-edge::after { content: ''; display: block; margin-inline: auto; width: 1px; height: 100%; background: var(--rule); }
  .pane-edge:hover::after, .pane-edge:focus-visible::after, .pane-edge:active::after { width: 2px; background: var(--accent); }
}
@media (width < 72rem) {
  .editor-grid:not([data-mobile-pane='evaluation']) > .evaluation-pane,
  .editor-grid:not([data-mobile-pane='original']) > .left-pane,
  .editor-grid:not([data-mobile-pane='editor']) > .right-pane { display: none; }
}

.vertical-reading {
  box-sizing: border-box;
  width: 100%;
  writing-mode: vertical-rl;
  line-break: strict;
  text-spacing-trim: trim-start;
}

.diff-legend { font-size: 0.9rem; }
.diff-content {
  margin-top: 0.5rem;
  padding: 0.85rem;
  border: 1px solid var(--rule);
  border-radius: 0.5rem;
  background: var(--paper);
  white-space: pre-wrap;
  font-family: "Noto Serif JP", var(--reading-font);
  font-size: 16px;
  line-height: 1.9;
  max-height: 26rem;
  overflow: auto;
}
.diff-content.vertical {
  writing-mode: vertical-rl;
  text-orientation: mixed;
  line-break: strict;
  height: 26rem;
  max-width: 100%;
}
.diff-content del { background: rgba(150, 70, 50, 0.14); text-decoration: line-through; text-decoration-thickness: 1.5px; }
.diff-content ins { background: rgba(121, 92, 67, 0.2); text-decoration: underline; text-underline-offset: 0.18em; }
.draft-diff { margin-top: 1rem; }
</style>
