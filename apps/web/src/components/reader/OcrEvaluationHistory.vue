<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { FetchError, ofetch } from 'ofetch'
import { MOCK_EVALUATION_BANNER, classifyEvaluationOrigin } from '../../utils/phase-a-safety'
import {
  DEFAULT_REVIEW_EVIDENCE, findingIdentity, nextUnreviewedFinding, resolveReviewEvidence,
  type ReviewJudgmentValue,
} from '../../utils/ocr-workflow'
import { StepperItem, StepperRoot, StepperTitle, StepperTrigger } from 'reka-ui'
import {
  evaluationArtifactDetailDtoSchema, evaluationHistoryDtoSchema, evaluationReviewDtoSchema, recordEvaluationReviewRequestSchema,
  type EvaluationArtifactDetailDto, type EvaluationFindingEntry, type EvaluationHistoryDto,
  type RecordEvaluationReviewRequest,
} from '@siso-den/shared'

const props = defineProps<{ sourceId: number, version: number, ocrRunId: string, altoArtifactId: string, canReview: boolean }>()
const emit = defineEmits<{
  overlay: [manifest: EvaluationArtifactDetailDto['manifest'] | undefined, findings: EvaluationFindingEntry[], selected: EvaluationFindingEntry | undefined]
  locate: [finding: EvaluationFindingEntry]
  transfer: [candidate: string]
}>()
const history = ref<EvaluationHistoryDto['runs']>([])
const selectedRunId = ref<string>()
const detail = ref<EvaluationArtifactDetailDto>()
const selectedFinding = ref<EvaluationFindingEntry>()
const refresh = ref(0)
const retryDetail = ref(0)
const historyState = ref<'loading' | 'ready' | 'error'>('loading')
const detailState = ref<'loading' | 'ready' | 'error'>('ready')
const filter = ref<'all' | 'issue' | 'unreadable' | 'unreviewed'>('all')
const page = ref<number>()
const issue = ref<EvaluationFindingEntry['issue']>()
const judgment = ref<'confirmed' | 'held' | 'dismissed'>()
const readability = ref<'readable' | 'unreadable'>()
const scope = computed(() => ({ version: props.version, ocrRunId: props.ocrRunId, altoArtifactId: props.altoArtifactId }))
const selectedRun = computed(() => history.value.find(run => run.id === selectedRunId.value))
const currentStep = computed(() => history.value.findIndex(run => run.id === selectedRunId.value) + 1)
const pages = computed(() => detail.value?.manifest.pages.map(entry => entry.page) ?? [])
const statusLabel = {
  pending: '実行待ち', running: '実行中', awaiting_review: '確認待ち', succeeded: '完了',
  failed: '失敗', unknown: '結果不明', cancelled: 'キャンセル',
}
const issueLabel = { omission: '欠落', substitution: '置換', insertion: '挿入', annotation: '注釈', layout: 'レイアウト' }
const judgmentLabel = { confirmed: '確認', held: '保留', dismissed: '却下' }
const reviewStatusLabel = { ...judgmentLabel, confirmed: '確認済み' }
const savingReview = ref(false)
const judgmentSelect = ref<HTMLSelectElement>()
const findingsList = ref<HTMLUListElement>()
const reviewMessages = ref(new Map<string, string>())
type PendingReview = {
  request: RecordEvaluationReviewRequest
  previousIds: Set<string>
  createdId?: string
}
const pendingReviews = ref(new Map<string, PendingReview>())
const artifactId = computed(() => detail.value?.artifact.id)
const pendingReview = computed(() => artifactId.value ? pendingReviews.value.get(artifactId.value) : undefined)
const reviewMessage = computed(() => artifactId.value ? reviewMessages.value.get(artifactId.value) : undefined)
// A-2: 所見ごとに入力途中の判断・根拠を保持し、別所見へ切り替えても消えないようにする。
// APIや保存契約は変えず、このコンポーネント内の下書きにのみ保持する。
type ReviewDraft = { judgment?: RecordEvaluationReviewRequest['judgment']; evidence: string }
const reviewDrafts = reactive(new Map<string, ReviewDraft>())
function reviewDraftKey(id: string, regionId: string, findingId: string) {
  return `${id}:${regionId}:${findingId}`
}
function currentReviewDraft(): ReviewDraft {
  const key = reviewTarget.value
  let draft = reviewDrafts.get(key)
  if (!draft) {
    draft = { evidence: '' }
    reviewDrafts.set(key, draft)
  }
  return draft
}
const reviewJudgment = computed<RecordEvaluationReviewRequest['judgment'] | undefined>({
  get: () => reviewDrafts.get(reviewTarget.value)?.judgment,
  set: (value) => { currentReviewDraft().judgment = value },
})
const evidence = computed<string>({
  get: () => reviewDrafts.get(reviewTarget.value)?.evidence ?? '',
  set: (value) => { currentReviewDraft().evidence = value },
})
const reviewTarget = computed(() => JSON.stringify([artifactId.value, selectedFinding.value?.regionId, selectedFinding.value?.id]))
const reviewInput = computed(() => recordEvaluationReviewRequestSchema.safeParse({
  regionId: selectedFinding.value?.regionId,
  findingId: selectedFinding.value?.id,
  judgment: reviewJudgment.value,
  evidence: evidence.value,
}))

// A-3: 履歴のRun情報と公開ManifestのpromptVersionという既存の信頼できる値だけでモックを判定する。
// 両方が非モックと確認できる場合以外（判定できない場合を含む）は候補転記を禁止する。
function originFor(promptVersion: string | null | undefined, model: string | null | undefined) {
  return classifyEvaluationOrigin({ promptVersion, model })
}
const origin = computed(() => originFor(
  detail.value?.manifest.promptVersion ?? selectedRun.value?.promptVersion,
  selectedRun.value?.model,
))
const canTransferFromResult = computed(() => origin.value.canTransferCandidates)
function runIsMock(run: { promptVersion: string | null; model: string | null }) {
  return originFor(run.promptVersion, run.model).isMock
}
function requestTransfer(candidate: string) {
  if (!props.canReview || !canTransferFromResult.value || !candidate.length) return
  emit('transfer', candidate)
}
const regionLabel: Record<string, string> = { evaluated: '評価済み', not_run: '未実行', invalid_response: '不正応答' }
const formatTime = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'medium' }).format

function label(finding: EvaluationFindingEntry) {
  if (finding.issue) return issueLabel[finding.issue]
  return finding.kind === 'unreadable' ? '判読不能' : '指摘なし'
}

function reviewsOf(finding: EvaluationFindingEntry) {
  return detail.value?.reviews.filter(row => row.regionId === finding.regionId && row.findingId === finding.id) ?? []
}

function reviewStatus(finding: EvaluationFindingEntry) {
  const latest = reviewsOf(finding).at(-1)
  return latest ? reviewStatusLabel[latest.judgment] : '未確認'
}

async function fetchDetail(id: string, signal?: AbortSignal) {
  const raw = await ofetch(`/api/evaluations/artifacts/${id}`, {
    query: { sourceId: props.sourceId, ...scope.value }, retry: 0, cache: 'no-store', signal,
  })
  return evaluationArtifactDetailDtoSchema.parse(raw)
}

async function reconcileReview(id: string, pending: PendingReview): Promise<boolean> {
  try {
    const updated = await fetchDetail(id)
    const match = updated.reviews.some(row => pending.createdId
      ? row.id === pending.createdId
      : row.isOwn && !pending.previousIds.has(row.id)
        && row.regionId === pending.request.regionId && row.findingId === pending.request.findingId
        && row.judgment === pending.request.judgment && row.evidence === pending.request.evidence)
    if (match) {
      // 実際に保存が確認できた下書きだけを破棄する（別の所見の下書きには触れない）
      reviewDrafts.delete(reviewDraftKey(id, pending.request.regionId, pending.request.findingId))
    }
    if (artifactId.value === id) {
      // 所見の参照を維持し、履歴だけを更新する。
      detail.value = { ...detail.value!, reviews: updated.reviews }
    }
    if (match || !pending.createdId) pendingReviews.value.delete(id)
    reviewMessages.value.set(id, match
      ? '確認記録を保存しました。'
      : pending.createdId
        ? '保存した記録を履歴で確認できません。履歴を再取得してください。'
        : '履歴に今回の記録は見つかりませんでした。履歴を確認してから判断を記録してください。')
    return match
  } catch {
    reviewMessages.value.set(id, '確認履歴を取得できませんでした。履歴を再取得してください。')
    return false
  }
}

async function refreshReview() {
  const id = artifactId.value
  const pending = pendingReview.value
  if (!id || !pending || savingReview.value) return
  savingReview.value = true
  try {
    await reconcileReview(id, pending)
  } finally {
    savingReview.value = false
  }
}

async function submitReview(inputData: RecordEvaluationReviewRequest): Promise<boolean> {
  const id = artifactId.value
  if (!id || !props.canReview || savingReview.value || pendingReview.value) return false
  const pending: PendingReview = {
    request: inputData,
    previousIds: new Set(detail.value?.reviews.map(row => row.id)),
  }
  savingReview.value = true
  pendingReviews.value.set(id, pending)
  reviewMessages.value.delete(id)
  try {
    try {
      const raw = await ofetch(`/api/evaluations/artifacts/${id}/reviews`, {
        method: 'POST', body: inputData, retry: 0,
      })
      pending.createdId = evaluationReviewDtoSchema.parse(raw).id
    } catch (error) {
      if (error instanceof FetchError && [400, 401, 403, 404, 422].includes(error.statusCode ?? 0)) {
        pendingReviews.value.delete(id)
        reviewMessages.value.set(id, '確認記録を保存できませんでした。対象の所見と操作権限を確認してください。')
        return false
      }
    }
    return await reconcileReview(id, pending)
  } finally {
    savingReview.value = false
  }
}

async function saveReview() {
  const input = reviewInput.value
  if (!input.success) return
  await submitReview(input.data)
}

function isUnreviewed(finding: EvaluationFindingEntry) {
  return reviewsOf(finding).length === 0
}

function findNextUnreviewed() {
  return nextUnreviewedFinding(findings.value, selectedFinding.value, isUnreviewed, findingIdentity)
}

// 記録後の移動では所見詳細のフォーカス（判断セレクト）を保ちつつ、原典側にも選択所見を通知する
async function advanceToFinding(target: EvaluationFindingEntry) {
  selectedFinding.value = target
  emit('locate', target)
  await nextTick()
  const activeButton = findingsList.value?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
  activeButton?.scrollIntoView({ block: 'nearest' })
  judgmentSelect.value?.focus()
}

async function goNextUnreviewed() {
  if (!artifactId.value) return
  const target = findNextUnreviewed()
  if (target) {
    await advanceToFinding(target)
    reviewMessages.value.set(artifactId.value, '次の未確認所見へ移動しました（確認記録の自動保存はしていません）。')
  } else {
    reviewMessages.value.set(artifactId.value, '表示中の所見に未確認のものはありません。絞り込み条件を確認してください。')
  }
}

// 既存APIの judgment（confirmed / dismissed）と evidence をそのまま使い、保存が履歴で確認できたときだけ次へ進む
async function saveJudgmentAndNext(judgment: 'confirmed' | 'dismissed') {
  const id = artifactId.value
  const finding = selectedFinding.value
  if (!id || !finding || !props.canReview || savingReview.value || pendingReview.value) return
  const parsed = recordEvaluationReviewRequestSchema.safeParse({
    regionId: finding.regionId,
    findingId: finding.id,
    judgment,
    evidence: resolveReviewEvidence(judgment, evidence.value),
  })
  if (!parsed.success) return
  const saved = await submitReview(parsed.data)
  if (!saved) return
  const target = findNextUnreviewed()
  if (target) {
    await advanceToFinding(target)
    reviewMessages.value.set(id, '確認記録を保存しました。次の未確認所見へ進みました。')
  } else {
    reviewMessages.value.set(id, '確認記録を保存しました。表示中の未確認所見は他にありません。')
  }
}

// 編集可能な定型文を下書きへ入れる（研究者が内容を確認・編集してから記録する。自動保存はしない）
function fillEvidenceTemplate(judgment: ReviewJudgmentValue) {
  evidence.value = DEFAULT_REVIEW_EVIDENCE[judgment]
}

function regionOf(finding: EvaluationFindingEntry) {
  return detail.value?.manifest.regions.find(region => region.id === finding.regionId)
}

const findings = computed(() => (detail.value?.findings ?? []).filter(finding => {
  const latestReview = reviewsOf(finding).at(-1)
  return (filter.value === 'all' || filter.value === finding.kind || (filter.value === 'unreviewed' && !latestReview))
    && (page.value === undefined || finding.page === page.value)
    && (!issue.value || finding.issue === issue.value)
    && (!judgment.value || latestReview?.judgment === judgment.value)
    && (!readability.value || (finding.kind === 'unreadable') === (readability.value === 'unreadable'))
}))

watch(findings, rows => {
  if (!selectedFinding.value || !rows.includes(selectedFinding.value)) selectedFinding.value = rows[0]
})

watch([detail, findings, selectedFinding], () => emit('overlay', detail.value?.manifest, findings.value, selectedFinding.value))

function selectFromImage(finding: EvaluationFindingEntry) {
  selectedFinding.value = findings.value.find(row => row.id === finding.id && row.regionId === finding.regionId)
}
defineExpose({ selectFromImage, canTransferFromResult })

watch(refresh, async (_, __, onCleanup) => {
  const request = new AbortController()
  onCleanup(() => request.abort())
  historyState.value = 'loading'
  try {
    const raw = await ofetch(`/api/sources/${props.sourceId}/evaluation-runs`, {
      query: scope.value, retry: 0, signal: request.signal,
    })
    if (request.signal.aborted) return
    history.value = evaluationHistoryDtoSchema.parse(raw).runs
    if (!selectedRun.value) selectedRunId.value = history.value[0]?.id
    historyState.value = 'ready'
  } catch {
    if (request.signal.aborted) return
    history.value = []
    selectedRunId.value = undefined
    historyState.value = 'error'
  }
}, { immediate: true })

watch([() => selectedRun.value?.artifactId, retryDetail], async ([id], _, onCleanup) => {
  const request = new AbortController()
  onCleanup(() => request.abort())
  detail.value = undefined
  selectedFinding.value = undefined
  page.value = undefined
  detailState.value = id ? 'loading' : 'ready'
  if (!id) return
  try {
    const result = await fetchDetail(id, request.signal)
    if (request.signal.aborted) return
    detail.value = result
    detailState.value = 'ready'
  } catch {
    if (!request.signal.aborted) detailState.value = 'error'
  }
}, { flush: 'sync' })
</script>

<template>
  <section class="evaluation" aria-labelledby="ocr-evaluation-heading">
    <header>
      <h2 id="ocr-evaluation-heading">AI評価履歴</h2>
      <button type="button" :disabled="historyState === 'loading'" @click="refresh++">履歴を更新</button>
    </header>
    <p v-if="historyState === 'loading'" role="status">評価履歴を読み込み中です。</p>
    <p v-else-if="historyState === 'error'" role="alert">評価履歴を取得できませんでした。</p>
    <p v-else-if="!history.length">このOCR成果に対応する評価履歴はありません。</p>
    <template v-else-if="selectedRun">
      <StepperRoot
        class="history" aria-label="評価履歴" :model-value="currentStep" :linear="false"
        @update:model-value="step => { if (step) selectedRunId = history[step - 1]?.id }"
      >
        <StepperItem v-for="(run, index) in history" :key="run.id" :step="index + 1">
          <StepperTrigger class="step">
            <StepperTitle><span v-if="runIsMock(run)" class="mock-tag">モック</span>{{ index === 0 ? '最新 · ' : '' }}{{ formatTime(new Date(run.createdAt)) }} · {{ statusLabel[run.status] }}</StepperTitle>
          </StepperTrigger>
        </StepperItem>
      </StepperRoot>
      <p>
        {{ statusLabel[selectedRun.status] }} · 受付 {{ formatTime(new Date(selectedRun.createdAt)) }}
        <span v-if="selectedRun.lastAttemptAt"> · 最終試行 {{ formatTime(new Date(selectedRun.lastAttemptAt)) }}</span>
        · モデル {{ selectedRun.model ?? '記録なし' }} · プロンプト {{ selectedRun.promptVersion ?? '記録なし' }}
      </p>
      <p v-if="runIsMock(selectedRun)" class="mock-banner" data-testid="mock-run-banner" role="status">{{ MOCK_EVALUATION_BANNER }}</p>
      <p v-if="selectedRun.failureCode">結果コード {{ selectedRun.failureCode }}</p>
      <p v-if="!selectedRun.artifactId" role="status">表示できる評価結果はありません。</p>
      <p v-else-if="detailState === 'loading'" role="status">所見を読み込み中です。</p>
      <div v-else-if="detailState === 'error'">
        <p role="alert">評価結果を取得できませんでした。</p>
        <button type="button" @click="retryDetail++">評価結果を再取得</button>
      </div>
      <template v-else-if="detail">
        <p v-if="origin.kind === 'mock'" class="mock-banner" data-testid="mock-detail-banner">{{ origin.label }}</p>
        <p v-else-if="origin.kind === 'unverified' && detail.findings.some(f => f.candidates?.length)" class="unverified-banner" data-testid="unverified-detail-banner">{{ origin.label }}</p>
        <p>評価済み {{ detail.coverage.evaluated }} / {{ detail.coverage.targeted }} 領域 · 判読不能を含む {{ detail.coverage.unreadable }} · 未実行 {{ detail.coverage.notRun }} · 不正応答 {{ detail.coverage.invalid }}</p>
        <details v-if="detail.coverage.notRun || detail.coverage.invalid">
          <summary>所見を取得できなかった領域</summary>
          <ul>
            <li v-for="region in detail.regions.filter(row => row.state !== 'evaluated')" :key="region.regionId">
              {{ detail.manifest.regions.find(row => row.id === region.regionId)?.page }}ページ · {{ region.regionId }} · {{ regionLabel[region.state] }}
            </li>
          </ul>
        </details>
        <div class="filters">
          <label>所見 <select v-model="filter">
            <option value="all">すべて</option><option value="issue">指摘あり</option>
            <option value="unreadable">判読不能</option><option value="unreviewed">未確認</option>
          </select></label>
          <label>ページ <select v-model="page">
            <option :value="undefined">すべて</option><option v-for="number in pages" :key="number" :value="number">{{ number }}</option>
          </select></label>
          <label>指摘種別 <select v-model="issue">
            <option :value="undefined">すべて</option><option v-for="(name, key) in issueLabel" :key="key" :value="key">{{ name }}</option>
          </select></label>
          <label>確認状態 <select v-model="judgment">
            <option :value="undefined">すべて</option><option v-for="(name, key) in reviewStatusLabel" :key="key" :value="key">{{ name }}</option>
          </select></label>
          <label>判読可能性 <select v-model="readability">
            <option :value="undefined">すべて</option><option value="readable">判読不能以外</option><option value="unreadable">判読不能</option>
          </select></label>
        </div>
        <p v-if="!findings.length">該当する所見はありません。</p>
        <div v-else class="findings">
          <ul ref="findingsList" aria-label="所見一覧">
            <li v-for="finding in findings" :key="JSON.stringify([finding.regionId, finding.id])">
              <button type="button" :aria-pressed="selectedFinding === finding" @click="selectedFinding = finding; emit('locate', finding)">
                {{ finding.page }}ページ · {{ label(finding) }} · {{ reviewStatus(finding) }}
                <span class="excerpt">{{ regionOf(finding)?.text }}</span>
              </button>
            </li>
          </ul>
          <div v-if="selectedFinding" class="finding-detail" aria-label="所見詳細">
            <h3>{{ selectedFinding.page }}ページ · {{ label(selectedFinding) }}</h3>
            <dl>
              <dt>評価状態</dt>
              <dd>
                {{ regionLabel[detail.regions.find(region => region.regionId === selectedFinding?.regionId)?.state ?? ''] ?? '記録なし' }}
                <span v-if="detail.regions.some(region => region.regionId === selectedFinding?.regionId && region.partialIssue)"> · 部分疑義</span>
              </dd>
              <dt>OCR文字列</dt><dd class="verbatim">{{ regionOf(selectedFinding)?.text || '文字列なし' }}</dd>
              <dt>AIの根拠</dt><dd class="verbatim">{{ selectedFinding.evidence }}</dd>
              <dt>AIの読み候補</dt>
              <dd v-if="selectedFinding.candidates?.length">
                <p v-if="canReview && canTransferFromResult">校訂欄で置換したい文字列を選ぶか、挿入位置にカーソルを置いてから候補を押してください（挿入と置換は下の転記先表示で確認できます）。</p>
                <p v-else-if="canReview && !canTransferFromResult" class="candidate-block-reason" data-testid="candidate-block-reason">
                  {{ origin.candidateBlockReason }}
                </p>
                <ul>
                  <li v-for="(candidate, index) in selectedFinding.candidates" :key="index">
                    <button
                      v-if="canReview && candidate.length && canTransferFromResult"
                      type="button" class="verbatim candidate-transfer-button" :data-testid="`candidate-transfer-${index}`"
                      :aria-label="`校訂欄に転記：${candidate}`" @click="requestTransfer(candidate)"
                    >
                      {{ candidate }}
                    </button>
                    <span v-else class="verbatim candidate-blocked" data-testid="candidate-blocked">{{ candidate }}</span>
                  </li>
                </ul>
              </dd>
              <dd v-else>候補なし</dd>
              <dt v-if="selectedFinding.rect || selectedFinding.reportedRect">位置情報</dt>
              <dd v-if="selectedFinding.rect || selectedFinding.reportedRect">
                <details class="tech-info">
                  <summary>技術情報（検証済み・未検証の座標値）</summary>
                  <p v-if="selectedFinding.rect">検証済み座標（ページ画像のpx）: {{ selectedFinding.rect.join(', ') }}</p>
                  <p v-if="selectedFinding.reportedRect">AIの申告座標（未検証）: {{ selectedFinding.reportedRect.join(', ') }}</p>
                  <p>領域ID: {{ selectedFinding.regionId }}</p>
                </details>
              </dd>
              <dt>確認状態</dt><dd>{{ reviewStatus(selectedFinding) }}</dd>
              <dt>確認履歴</dt>
              <dd v-if="reviewsOf(selectedFinding).length">
                <ul><li v-for="row in reviewsOf(selectedFinding)" :key="row.id">
                  {{ judgmentLabel[row.judgment] }} · {{ formatTime(new Date(row.createdAt)) }} · {{ row.isOwn ? '自分' : '他の確認者' }}
                  <div class="verbatim">{{ row.evidence }}</div>
                </li></ul>
              </dd>
              <dd v-else>未確認</dd>
            </dl>
            <form v-if="canReview" @submit.prevent="saveReview">
              <fieldset :disabled="savingReview || !!pendingReview">
                <legend>この所見への判断を記録</legend>
                <label>判断
                  <select ref="judgmentSelect" v-model="reviewJudgment" required>
                    <option :value="undefined" disabled>選択してください</option>
                    <option v-for="(name, key) in judgmentLabel" :key="key" :value="key">{{ name }}</option>
                  </select>
                </label>
                <label>根拠・補足（必須）
                  <textarea v-model="evidence" required maxlength="2000" rows="3" />
                </label>
                <div class="template-actions">
                  <button type="button" @click="fillEvidenceTemplate('confirmed')">確認の定型文を入力</button>
                  <button type="button" @click="fillEvidenceTemplate('dismissed')">却下の定型文を入力</button>
                </div>
                <button type="submit" :disabled="!reviewInput.success">判断を記録</button>
                <div class="quick-review-actions" role="group" aria-label="所見の連続確認">
                  <button type="button" data-testid="confirm-next-button" :disabled="savingReview || !!pendingReview" @click="saveJudgmentAndNext('confirmed')">確認（採用）して次へ</button>
                  <button type="button" data-testid="dismiss-next-button" :disabled="savingReview || !!pendingReview" @click="saveJudgmentAndNext('dismissed')">却下して次へ</button>
                </div>
                <p class="review-hint">連続確認ボタンは根拠欄の文章（空欄のときは判断内容を示す既定文）を記録し、保存を確認できた場合だけ次の未確認所見へ進みます。原典照合の有無などの事実は自動では書き込みません。</p>
                <button type="button" class="next-unreviewed" data-testid="next-unreviewed-button" @click="goNextUnreviewed">次の未確認所見へ（記録せず移動）</button>
              </fieldset>
            </form>
          </div>
        </div>
        <p v-if="savingReview" role="status">確認履歴を照合中です。</p>
        <p v-else-if="reviewMessage" role="status">{{ reviewMessage }}</p>
        <button v-if="pendingReview" type="button" :disabled="savingReview" @click="refreshReview">確認履歴を再取得</button>
      </template>
    </template>
  </section>
</template>

<style scoped>
.evaluation { border: 1px solid #ded5c7; border-radius: 0.5rem; padding: 1rem; margin-block: 1rem; min-width: 0; }
header, .filters { display: flex; flex-wrap: wrap; align-items: center; gap: 0.6rem; }
header { justify-content: space-between; }
.history { display: flex; overflow-x: auto; gap: 0.4rem; padding: 0.4rem 0.2rem; }
.step { white-space: nowrap; }
button { border: 1px solid #cdbda8; padding: 0.35rem 0.6rem; border-radius: 0.3rem; }
.step[data-state='active'], button[aria-pressed='true'] { background: #eee1cd; border-color: #8a6d45; }
.evaluation { container-type: inline-size; margin: 0; }
.findings { display: grid; gap: 1rem; margin-block-start: 0.75rem; }
.findings > ul { list-style: none; margin: 0; padding: 0.2rem; max-height: 15rem; overflow: auto; }
.findings > ul button { width: 100%; text-align: start; margin-block-end: 0.25rem; }
.excerpt { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mock-banner { border: 1px solid #9c5a24; background: #fbeed9; color: #5b3416; padding: 0.5rem 0.7rem; border-radius: 0.3rem; font-weight: 700; }
.mock-tag { display: inline-block; margin-inline-end: 0.35rem; padding: 0 0.35rem; border: 1px solid #9c5a24; border-radius: 0.25rem; font-size: 0.8em; font-weight: 700; }
.candidate-block-reason { font-weight: 600; }
.verbatim { white-space: pre-wrap; overflow-wrap: anywhere; }
dd { margin: 0 0 0.55rem; }
dt { font-weight: 600; }
fieldset { display: grid; gap: 0.5rem; min-inline-size: 0; }
fieldset label { display: grid; gap: 0.25rem; }
textarea { width: 100%; resize: vertical; }
.template-actions, .quick-review-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; }
.quick-review-actions button { font-weight: 700; background: #f5ede1; }
.review-hint { margin: 0; font-size: 0.8rem; opacity: 0.85; }
.next-unreviewed { justify-self: start; }
.tech-info summary { cursor: pointer; font-weight: 600; }
.tech-info p { margin: 0.3rem 0 0; }
@container (min-width: 33rem) {
  .findings { grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); }
}
</style>
