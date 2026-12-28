<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useResizeObserver } from '@vueuse/core'
import OpenSeadragon from 'openseadragon'
import { z } from 'zod'
import type { EvaluationArtifactDetailDto, EvaluationFindingEntry } from '@siso-den/shared'

type Rect = NonNullable<EvaluationFindingEntry['rect']>
type Manifest = EvaluationArtifactDetailDto['manifest']
const props = defineProps<{
  url: string
  page: number
  originalSha256?: string
  alto?: { width: number, height: number, renderScale: number }
  manifest?: Manifest
  findings: EvaluationFindingEntry[]
  selected?: EvaluationFindingEntry
  focusRequest: number
  canSelect: boolean
}>()
const emit = defineEmits<{ marker: [finding: EvaluationFindingEntry] }>()

const frameSchema = z.object({
  page: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  rotation: z.number().int(),
  renderScale: z.number().positive(),
  originalSha256: z.string().regex(/^[a-f0-9]{64}$/),
  basis: z.literal('rendered_page_pixels'),
})
const host = ref<HTMLDivElement>()
const overlay = ref<SVGSVGElement>()
const frame = shallowRef<z.infer<typeof frameSchema>>()
const item = shallowRef<OpenSeadragon.TiledImage>()
const transform = ref('')
const state = ref<'loading' | 'ready' | 'failed'>('loading')
const selecting = ref(false)
const manual = defineModel<{ kind: 'manual', page: number, rect: Rect }>('manualRegion')
const draft = ref<Rect>()
let drag: { pointerId: number, point: OpenSeadragon.Point } | undefined
let viewer: OpenSeadragon.Viewer | undefined
let imageUrl: string | undefined
let lastFocus = 0
const request = new AbortController()

const pageMatches = computed(() => {
  const info = frame.value
  const size = item.value?.getContentSize()
  return !!info && !!size && info.page === props.page && info.originalSha256 === props.originalSha256
    && info.width === size.x && info.height === size.y
})
const evaluationMatches = computed(() => {
  const info = frame.value
  const page = props.manifest?.pages.find(row => row.page === props.page)
  return pageMatches.value && !!info && !!page && props.manifest?.originalSha256 === info.originalSha256
    && page.width === info.width && page.height === info.height
    && page.rotation === info.rotation && page.renderScale === info.renderScale
})
const canDraw = computed(() => {
  const info = frame.value
  return props.canSelect && pageMatches.value && !!info && info.width === props.alto?.width
    && info.height === props.alto.height && info.renderScale === props.alto.renderScale
})
const markers = computed(() => {
  const info = frame.value
  if (!info || !evaluationMatches.value) return []
  return props.findings.flatMap(finding => {
    const rect = finding.rect
    if (!rect || finding.page !== props.page || rect[0] + rect[2] > info.width || rect[1] + rect[3] > info.height) return []
    return [{ finding, rect, key: JSON.stringify([finding.regionId, finding.id]) }]
  })
})
// 選択中所見の親region（ALTO由来の信頼済み領域）の矩形。finding.rect が無い・ずれている場合の照合補助に使う。
const parentRegion = computed(() => {
  const info = frame.value
  if (!info || !evaluationMatches.value || !props.selected || props.selected.page !== props.page) return null
  const rect = props.manifest?.regions.find(row => row.id === props.selected?.regionId)?.rect
  if (!rect || rect[0] < 0 || rect[1] < 0 || rect[0] + rect[2] > info.width || rect[1] + rect[3] > info.height) return null
  return { rect, label: `${props.selected.regionId} の親領域` }
})
const showParentRegion = computed(() => {
  const parent = parentRegion.value
  if (!parent) return false
  const own = props.selected?.rect
  return !own || own.join(',') !== parent.rect.join(',')
})
function isSelected(finding: EvaluationFindingEntry) {
  return finding.regionId === props.selected?.regionId && finding.id === props.selected.id
}

function updateOverlay() {
  const image = item.value
  if (!image || !host.value?.clientWidth || !host.value.clientHeight) return
  const origin = image.imageToViewerElementCoordinates(new OpenSeadragon.Point(0, 0))
  const x = image.imageToViewerElementCoordinates(new OpenSeadragon.Point(1, 0)).minus(origin)
  const y = image.imageToViewerElementCoordinates(new OpenSeadragon.Point(0, 1)).minus(origin)
  transform.value = `matrix(${x.x} ${x.y} ${y.x} ${y.y} ${origin.x} ${origin.y})`
}

function focusMarker() {
  if (lastFocus === props.focusRequest || !viewer || !item.value || !host.value?.clientWidth) return
  const marker = markers.value.find(row => isSelected(row.finding))
  const targetRect = marker?.rect ?? parentRegion.value?.rect
  if (!targetRect) return
  lastFocus = props.focusRequest
  const [x, y, width, height] = targetRect
  const margin = Math.max(24, width * 0.3, height * 0.3)
  viewer.viewport.fitBoundsWithConstraints(item.value.imageToViewportRectangle(
    x - margin, y - margin, width + margin * 2, height + margin * 2,
  ), true)
  updateOverlay()
}
watch([markers, () => props.selected, () => props.focusRequest], focusMarker, { flush: 'post' })
useResizeObserver(host, () => {
  updateOverlay()
  focusMarker()
})
watch(canDraw, allowed => {
  if (!allowed) {
    selecting.value = false
    manual.value = undefined
  }
})
watch(selecting, enabled => {
  viewer?.setMouseNavEnabled(!enabled)
  cancelDrag()
})

onMounted(async () => {
  try {
    const response = await fetch(props.url, { signal: request.signal, cache: 'no-store' })
    if (!response.ok || response.headers.get('content-type') !== 'image/png') throw new Error('preview_unavailable')
    const info = frameSchema.safeParse(JSON.parse(response.headers.get('x-siso-page-frame') ?? 'null'))
    const image = await response.blob()
    if (request.signal.aborted || !host.value) return
    frame.value = info.success ? info.data : undefined
    imageUrl = URL.createObjectURL(image)
    const tileSource = { type: 'image', url: imageUrl, buildPyramid: false }
    viewer = OpenSeadragon({
      element: host.value, showNavigationControl: false, drawer: 'canvas',
      tileSources: tileSource,
    })
    viewer.addHandler('open', () => {
      item.value = viewer?.world.getItemAt(0)
      state.value = 'ready'
      updateOverlay()
      focusMarker()
    })
    viewer.addHandler('open-failed', () => { state.value = 'failed' })
    viewer.addHandler('update-viewport', updateOverlay)
  } catch {
    if (!request.signal.aborted) state.value = 'failed'
  }
})
onBeforeUnmount(() => {
  request.abort()
  viewer?.destroy()
  if (imageUrl) URL.revokeObjectURL(imageUrl)
})

function zoom(factor: number) {
  viewer?.viewport.zoomBy(factor)
  viewer?.viewport.applyConstraints()
}

function imagePoint(event: PointerEvent, clamp = true) {
  const bounds = overlay.value?.getBoundingClientRect()
  const info = frame.value
  if (!bounds || !item.value || !info) return
  const point = item.value.viewerElementToImageCoordinates(new OpenSeadragon.Point(
    event.clientX - bounds.left, event.clientY - bounds.top,
  ))
  if (!clamp && (point.x < 0 || point.y < 0 || point.x > info.width || point.y > info.height)) return
  return new OpenSeadragon.Point(
    Math.round(Math.max(0, Math.min(info.width, point.x))),
    Math.round(Math.max(0, Math.min(info.height, point.y))),
  )
}

function startDrag(event: PointerEvent) {
  if (!selecting.value || !canDraw.value || drag || event.button !== 0) return
  const point = imagePoint(event, false)
  if (!point) return
  overlay.value?.setPointerCapture(event.pointerId)
  drag = { pointerId: event.pointerId, point }
}

function moveDrag(event: PointerEvent) {
  if (drag?.pointerId !== event.pointerId) return
  const end = imagePoint(event)
  if (!end) return
  const start = drag.point
  draft.value = [Math.min(start.x, end.x), Math.min(start.y, end.y), Math.abs(start.x - end.x), Math.abs(start.y - end.y)]
}

function finishDrag(event: PointerEvent) {
  if (drag?.pointerId !== event.pointerId) return
  moveDrag(event)
  const rect = draft.value
  if (rect && rect[2] > 0 && rect[3] > 0) {
    manual.value = { kind: 'manual', page: props.page, rect }
    selecting.value = false
  }
  cancelDrag()
}

function cancelDrag() {
  const pointerId = drag?.pointerId
  drag = undefined
  if (pointerId !== undefined && overlay.value?.hasPointerCapture(pointerId)) overlay.value.releasePointerCapture(pointerId)
  draft.value = undefined
}
</script>

<template>
  <div>
    <div class="viewer-actions">
      <button type="button" :disabled="state !== 'ready'" @click="zoom(1.5)">拡大</button>
      <button type="button" :disabled="state !== 'ready'" @click="zoom(1 / 1.5)">縮小</button>
      <button type="button" :disabled="state !== 'ready'" @click="viewer?.viewport.goHome()">全体を表示</button>
      <button v-if="canSelect" type="button" :aria-pressed="selecting" :disabled="!canDraw" @click="selecting = !selecting">
        {{ selecting ? '選択を中止' : '矩形を選択' }}
      </button>
      <button v-if="manual" type="button" @click="manual = undefined">選択範囲を解除</button>
    </div>
    <p v-if="selecting" role="status">原典画像上をドラッグして範囲を選択してください。</p>
    <p v-if="state === 'failed'" role="alert">原典画像を表示できませんでした。</p>
    <p v-else-if="state === 'loading'" role="status">原典画像を読み込み中です。</p>
    <p v-else-if="manifest?.pages.some(row => row.page === page) && !evaluationMatches" role="status">
      評価時と同じ原典座標であることを確認できません。指摘領域は表示していません。
    </p>
    <div class="viewer-frame" :data-state="state">
      <div ref="host" class="viewer-host" role="img" :aria-label="`原典画像・${page}ページ`" />
      <svg
        ref="overlay" class="annotation-layer" :class="{ selecting }"
        @pointerdown="startDrag" @pointermove="moveDrag" @pointerup="finishDrag"
        @pointercancel="cancelDrag" @lostpointercapture="cancelDrag"
      >
        <g v-if="transform" :transform="transform">
          <rect
            v-if="showParentRegion && parentRegion" class="region-parent-marker"
            :x="parentRegion.rect[0]" :y="parentRegion.rect[1]"
            :width="parentRegion.rect[2]" :height="parentRegion.rect[3]"
            vector-effect="non-scaling-stroke" aria-hidden="true"
          />
          <rect
            v-for="{ finding, rect, key } in markers" :key="key"
            class="finding-marker" :class="{ active: isSelected(finding) }"
            :x="rect[0]" :y="rect[1]" :width="rect[2]" :height="rect[3]"
            :tabindex="selecting ? -1 : 0" role="button"
            :aria-label="`${finding.page}ページの指摘 ${finding.id}`" :aria-pressed="isSelected(finding)"
            vector-effect="non-scaling-stroke"
            @click="!selecting && emit('marker', finding)"
            @keydown.enter.prevent="!selecting && emit('marker', finding)"
            @keydown.space.prevent="!selecting && emit('marker', finding)"
          />
          <rect
            v-if="canDraw && (draft ?? manual)" class="manual-marker"
            :x="(draft ?? manual!.rect)[0]" :y="(draft ?? manual!.rect)[1]"
            :width="(draft ?? manual!.rect)[2]" :height="(draft ?? manual!.rect)[3]"
            vector-effect="non-scaling-stroke"
          />
        </g>
      </svg>
    </div>
  </div>
</template>

<style scoped>
.viewer-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-block-end: 0.4rem; }
.viewer-frame { position: relative; height: clamp(19rem, 52vh, 42rem); background: var(--paper); overflow: hidden; }
.viewer-host, .annotation-layer { position: absolute; inset: 0; width: 100%; height: 100%; }
.annotation-layer { pointer-events: none; }
.annotation-layer.selecting { pointer-events: auto; cursor: crosshair; touch-action: none; }
.finding-marker { fill: #a45b191f; stroke: #a45b19; stroke-width: 2; pointer-events: all; cursor: pointer; }
.finding-marker.active, .finding-marker:focus { fill: #ac381f33; stroke: #ac381f; stroke-width: 3; }
.selecting .finding-marker { pointer-events: none; }
.manual-marker { fill: #4c694528; stroke: #4c6945; stroke-width: 2; stroke-dasharray: 5 3; }
.region-parent-marker { fill: none; stroke: #2d5a88; stroke-width: 2; stroke-dasharray: 8 4; pointer-events: none; }
</style>
