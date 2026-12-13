<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { pdfjs, getPageText, type PDFDocumentProxy } from './pdfjs'
import type { NormRect } from '../../knowledge/models'
import type { PdfPosition } from './textSelection'

const props = defineProps<{
  doc: PDFDocumentProxy
  sourceId: string
  pageNumber: number
  /** CSS px per PDF unit for layout and the text layer. */
  scale: number
  /** CSS px per PDF unit for the canvas bitmap; trails `scale` while zooming. */
  renderScale: number
  /** PDF-space page size. */
  size: { width: number; height: number }
  active: boolean
  /** Extra bitmap multiplier for the canvas world zoom; 1 in full screen. */
  renderZoom: number
  /** Saved captures on this page, with their ids so they can be deleted. */
  highlights: { id: string; rect: NormRect }[]
  flashRects: NormRect[]
  /** Find-in-document matches; `active` marks the one the reader is on. */
  searchRects: { rect: NormRect; active: boolean }[]
  anchor: PdfPosition | null
  /** Show delete buttons on saved highlights (Notes Mode). */
  deletable: boolean
  /** Render the visible region sharply when the page bitmap hits its memory cap. */
  detail: boolean
  /** Bumped by the viewer once scrolling or layout settles. */
  viewTick: number
}>()

const emit = defineEmits<{
  ready: [page: number, pageEl: HTMLElement, textDivs: HTMLElement[]]
  teardown: [page: number]
  measured: [page: number, size: { width: number; height: number }]
  'delete-capture': [captureId: string]
}>()

const MAX_CANVAS_PIXELS = 12_000_000

const pageEl = ref<HTMLElement | null>(null)
const canvasHost = ref<HTMLElement | null>(null)
const textHost = ref<HTMLElement | null>(null)
const caret = ref<NormRect | null>(null)
const error = ref<string | null>(null)

let canvasTask: ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['render']> | null = null
let textTask: InstanceType<typeof pdfjs.TextLayer> | null = null
let textTaskScale = 0
const textLayer = shallowRef<InstanceType<typeof pdfjs.TextLayer> | null>(null)
let textLayerScale = 0
let renderedCanvasKey = ''
let canvasGeneration = 0
let textGeneration = 0

const cssW = computed(() => props.size.width * props.scale)
const cssH = computed(() => props.size.height * props.scale)

// ---------- Delete button for saved highlights (Notes Mode) ----------
// One button per highlighted passage, pinned to the passage's top-right
// corner, not to the line under the pointer. The whole passage, the gaps
// between its lines, and a margin that covers the button count as "on it",
// so moving the pointer to the button never makes it disappear.
const HOVER_MARGIN_PX = 16
const HIDE_DELAY_MS = 350

/** Bounding box of each capture's highlight on this page (normalized). */
const passages = computed(() => {
  const boxes = new Map<string, { x0: number; y0: number; x1: number; y1: number }>()
  for (const h of props.highlights) {
    const b = boxes.get(h.id)
    const x1 = h.rect.x + h.rect.w
    const y1 = h.rect.y + h.rect.h
    if (!b) boxes.set(h.id, { x0: h.rect.x, y0: h.rect.y, x1, y1 })
    else boxes.set(h.id, { x0: Math.min(b.x0, h.rect.x), y0: Math.min(b.y0, h.rect.y), x1: Math.max(b.x1, x1), y1: Math.max(b.y1, y1) })
  }
  return boxes
})

/** The saved passage under the pointer, if any. */
const hoveredId = ref<string | null>(null)
let hideTimer: number | undefined

function setHovered(id: string | null) {
  if (id) {
    clearTimeout(hideTimer)
    hideTimer = undefined
    hoveredId.value = id
  } else if (hoveredId.value && hideTimer === undefined) {
    // A short grace period, so a quick reach for the button still lands.
    hideTimer = window.setTimeout(() => {
      hideTimer = undefined
      hoveredId.value = null
    }, HIDE_DELAY_MS)
  }
}

function onPointerMove(e: PointerEvent) {
  if (!props.deletable) return
  if ((e.target as HTMLElement).closest?.('.mark__delete')) return setHovered(hoveredId.value)
  const box = pageEl.value?.getBoundingClientRect()
  if (!box || !box.width || !box.height) return
  const x = (e.clientX - box.left) / box.width
  const y = (e.clientY - box.top) / box.height
  const mx = HOVER_MARGIN_PX / box.width
  const my = HOVER_MARGIN_PX / box.height
  // The smallest passage containing the pointer wins when passages overlap.
  let best: { id: string; area: number } | null = null
  for (const [id, b] of passages.value) {
    if (x < b.x0 - mx || x > b.x1 + mx || y < b.y0 - my || y > b.y1 + my) continue
    const area = (b.x1 - b.x0) * (b.y1 - b.y0)
    if (!best || area < best.area) best = { id, area }
  }
  setHovered(best?.id ?? null)
}

function onPointerLeave() {
  setHovered(null)
}

const deleteButton = computed(() => {
  const id = hoveredId.value
  const b = id ? passages.value.get(id) : undefined
  return id && b ? { id, style: { left: `${b.x1 * 100}%`, top: `${b.y0 * 100}%` } } : null
})

function onDelete() {
  const id = hoveredId.value
  if (!id) return
  clearTimeout(hideTimer)
  hideTimer = undefined
  hoveredId.value = null
  emit('delete-capture', id)
}

watch(
  () => props.deletable,
  (on) => {
    if (!on) {
      clearTimeout(hideTimer)
      hideTimer = undefined
      hoveredId.value = null
    }
  },
)
// The passage was deleted elsewhere: drop its button.
watch(passages, (p) => {
  if (hoveredId.value && !p.has(hoveredId.value)) hoveredId.value = null
})

/** Bitmap pixels per layout px needed to look sharp on this screen. */
function sharpScale() {
  return (window.devicePixelRatio || 1) * Math.max(0.5, props.renderZoom)
}

/** Largest bitmap scale for an area of this size that stays under the memory cap. */
function cappedScale(width: number, height: number) {
  return Math.sqrt(MAX_CANVAS_PIXELS / (width * height))
}

async function renderCanvas() {
  const gen = ++canvasGeneration
  let started: ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['render']> | null = null
  try {
    const page = await props.doc.getPage(props.pageNumber)
    if (gen !== canvasGeneration) return
    const base = page.getViewport({ scale: 1 })
    if (Math.abs(base.width - props.size.width) > 0.5 || Math.abs(base.height - props.size.height) > 0.5) {
      emit('measured', props.pageNumber, { width: base.width, height: base.height })
    }

    const viewport = page.getViewport({ scale: props.renderScale })
    // Bitmap resolution follows the settled zoom so text stays crisp, capped by memory.
    const outputScale = Math.min(sharpScale(), cappedScale(viewport.width, viewport.height))
    const key = `${props.renderScale}:${outputScale.toFixed(3)}`
    if (key === renderedCanvasKey) return

    const canvas = document.createElement('canvas')
    canvas.width = Math.floor(viewport.width * outputScale)
    canvas.height = Math.floor(viewport.height * outputScale)
    canvasTask?.cancel()
    started = page.render({
      canvas,
      viewport,
      transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined,
    })
    canvasTask = started
    await started.promise
    canvasTask = null
    if (gen !== canvasGeneration || !canvasHost.value) return
    // Swap only when the new bitmap is ready: no blank flash while re-rendering.
    canvasHost.value.replaceChildren(canvas)
    renderedCanvasKey = key
    error.value = null
  } catch (e) {
    if (canvasTask === started) canvasTask = null
    if (e instanceof Error && e.name === 'RenderingCancelledException') return
    console.error(e)
    error.value = 'Could not render page'
  }
}

async function renderText() {
  // The current layer already matches; drop any stale in-flight render.
  if (textLayer.value && textLayerScale === props.scale) {
    if (textTask && textTaskScale !== props.scale) {
      textGeneration++
      textTask.cancel()
      textTask = null
      textTaskScale = 0
    }
    return
  }
  if (textTask && textTaskScale === props.scale) return

  const gen = ++textGeneration
  let started: InstanceType<typeof pdfjs.TextLayer> | null = null
  try {
    const page = await props.doc.getPage(props.pageNumber)
    if (gen !== textGeneration) return
    if (textLayer.value && textLayerScale === props.scale) return

    const viewport = page.getViewport({ scale: props.scale })
    const { content } = await getPageText(props.sourceId, props.pageNumber)
    if (gen !== textGeneration || !textHost.value) return

    textTask?.cancel()
    // Render into a detached container, then swap: the old layer stays visible
    // until the new one is ready, so zooming never blanks the text.
    const container = document.createElement('div')
    container.className = 'textLayer'
    const tl = new pdfjs.TextLayer({ textContentSource: content, container, viewport })
    started = tl
    textTask = tl
    textTaskScale = props.scale
    await tl.render()
    if (gen !== textGeneration || !textHost.value) {
      tl.cancel()
      return
    }
    textTask = null
    textTaskScale = 0
    const old = textLayer.value
    textLayer.value = tl
    textLayerScale = props.scale
    textHost.value.replaceChildren(container)
    old?.cancel()
    emit('ready', props.pageNumber, pageEl.value!, tl.textDivs)
    updateCaret()
    error.value = null
  } catch (e) {
    if (textTask === started) {
      textTask = null
      textTaskScale = 0
    }
    if (e instanceof Error && e.name === 'RenderingCancelledException') return
    console.error(e)
    error.value = 'Could not render page'
  }
}

// ---------- High-zoom detail ----------
// A whole page at high zoom can't fit under the memory cap, so its bitmap goes
// soft. A second canvas then renders only the visible region at full sharpness.
// Its size depends on the window, not the zoom. It's placed in page percentages,
// so it stays aligned while scrolling and zooming until the next render.
const DETAIL_MARGIN = 0.25 // extra around the view, so small scrolls stay sharp

const detailHost = ref<HTMLElement | null>(null)
type Region = { x0: number; y0: number; x1: number; y1: number; renderScale: number }
type RenderTask = ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['render']>
let detailTask: RenderTask | null = null
let detailGeneration = 0
/** What's on screen, and what's being rendered to replace it. */
let shownRegion: Region | null = null
let pendingRegion: Region | null = null

function clearDetail() {
  detailGeneration++
  detailTask?.cancel()
  detailTask = null
  shownRegion = null
  pendingRegion = null
  detailHost.value?.replaceChildren()
}

function covers(r: Region | null, x0: number, y0: number, x1: number, y1: number) {
  return !!r && r.renderScale === props.renderScale && r.x0 <= x0 && r.y0 <= y0 && r.x1 >= x1 && r.y1 >= y1
}

async function renderDetail() {
  const el = pageEl.value
  const scroller = el?.closest('.pdf__scroller')
  const width = props.size.width * props.renderScale
  const height = props.size.height * props.renderScale
  // The page bitmap is already sharp at this zoom: nothing to add.
  if (!props.detail || !props.active || !el || !scroller || cappedScale(width, height) >= sharpScale() * 0.98) {
    clearDetail()
    return
  }

  // The visible part of the page, as fractions of the page.
  const p = el.getBoundingClientRect()
  const s = scroller.getBoundingClientRect()
  const vx0 = (Math.max(p.left, s.left) - p.left) / p.width
  const vy0 = (Math.max(p.top, s.top) - p.top) / p.height
  const vx1 = (Math.min(p.right, s.left + scroller.clientWidth) - p.left) / p.width
  const vy1 = (Math.min(p.bottom, s.top + scroller.clientHeight) - p.top) / p.height
  if (vx1 <= vx0 || vy1 <= vy0) {
    clearDetail()
    return
  }
  if (covers(shownRegion, vx0, vy0, vx1, vy1) || covers(pendingRegion, vx0, vy0, vx1, vy1)) return

  const expand = (margin: number) => {
    const mx = (vx1 - vx0) * margin
    const my = (vy1 - vy0) * margin
    return { x0: Math.max(0, vx0 - mx), y0: Math.max(0, vy0 - my), x1: Math.min(1, vx1 + mx), y1: Math.min(1, vy1 + my) }
  }
  // Drop the margin before giving up sharpness on a very large window.
  let f = expand(DETAIL_MARGIN)
  if ((f.x1 - f.x0) * width * (f.y1 - f.y0) * height * sharpScale() ** 2 > MAX_CANVAS_PIXELS) f = expand(0)
  const ds = Math.min(sharpScale(), cappedScale((f.x1 - f.x0) * width, (f.y1 - f.y0) * height))

  // Whole device pixels, so the region's edges land exactly on the bitmap grid.
  const left = Math.floor(f.x0 * width * ds)
  const top = Math.floor(f.y0 * height * ds)
  const right = Math.ceil(f.x1 * width * ds)
  const bottom = Math.ceil(f.y1 * height * ds)

  const gen = ++detailGeneration
  detailTask?.cancel()
  detailTask = null
  const region: Region = {
    x0: left / (width * ds),
    y0: top / (height * ds),
    x1: right / (width * ds),
    y1: bottom / (height * ds),
    renderScale: props.renderScale,
  }
  pendingRegion = region
  let started: RenderTask | null = null
  try {
    const page = await props.doc.getPage(props.pageNumber)
    if (gen !== detailGeneration) return
    const canvas = document.createElement('canvas')
    canvas.width = right - left
    canvas.height = bottom - top
    canvas.style.left = `${region.x0 * 100}%`
    canvas.style.top = `${region.y0 * 100}%`
    canvas.style.width = `${(region.x1 - region.x0) * 100}%`
    canvas.style.height = `${(region.y1 - region.y0) * 100}%`
    started = page.render({
      canvas,
      viewport: page.getViewport({ scale: props.renderScale }),
      transform: [ds, 0, 0, ds, -left, -top],
    })
    detailTask = started
    await started.promise
    if (gen !== detailGeneration || !detailHost.value) return
    detailTask = null
    pendingRegion = null
    shownRegion = region
    detailHost.value.replaceChildren(canvas)
  } catch (e) {
    if (detailTask === started) detailTask = null
    if (pendingRegion === region) pendingRegion = null
    // The soft page bitmap is still showing, so a failure here isn't fatal.
    if (!(e instanceof Error && e.name === 'RenderingCancelledException')) console.warn('Could not render page detail', e)
  }
}

watch(
  () => [props.detail, props.active, props.renderScale, props.renderZoom, props.viewTick] as const,
  () => void renderDetail(),
  { flush: 'post' },
)

function teardown() {
  clearDetail()
  canvasGeneration++
  textGeneration++
  canvasTask?.cancel()
  canvasTask = null
  textTask?.cancel()
  textTask = null
  textTaskScale = 0
  textLayer.value?.cancel()
  textLayer.value = null
  textLayerScale = 0
  renderedCanvasKey = ''
  canvasHost.value?.replaceChildren()
  textHost.value?.replaceChildren()
  emit('teardown', props.pageNumber)
}

watch(
  () => [props.active, props.scale, props.renderScale, props.renderZoom] as const,
  ([active]) => {
    if (!active) {
      teardown()
      return
    }
    void renderCanvas()
    void renderText()
  },
  { immediate: true },
)

function updateCaret() {
  const a = props.anchor
  const div = a ? textLayer.value?.textDivs[a.item] : undefined
  const node = div?.firstChild
  if (!a || !node || !pageEl.value) {
    caret.value = null
    return
  }
  const range = document.createRange()
  const off = Math.min(a.offset, node.textContent!.length)
  range.setStart(node, off)
  range.setEnd(node, off)
  let r = range.getBoundingClientRect()
  if (r.height === 0) r = div!.getBoundingClientRect()
  const box = pageEl.value.getBoundingClientRect()
  caret.value = {
    x: (r.left - box.left) / box.width,
    y: (r.top - box.top) / box.height,
    w: 0,
    h: r.height / box.height,
  }
}
watch(() => props.anchor, updateCaret)

onBeforeUnmount(teardown)

const pct = (r: NormRect) => ({
  left: `${r.x * 100}%`,
  top: `${r.y * 100}%`,
  width: `${r.w * 100}%`,
  height: `${r.h * 100}%`,
})
</script>

<template>
  <div
    ref="pageEl"
    class="pdf-page"
    :data-page="pageNumber"
    :style="{ width: `${cssW}px`, height: `${cssH}px`, '--total-scale-factor': scale }"
    @pointermove="onPointerMove"
    @pointerleave="onPointerLeave"
  >
    <div ref="canvasHost" class="pdf-page__canvas" />
    <div ref="detailHost" class="pdf-page__detail" />
    <div class="pdf-page__marks">
      <div
        v-for="(h, i) in highlights"
        :key="'h' + i"
        class="mark mark--saved"
        :class="{ 'is-target': deleteButton?.id === h.id }"
        :style="pct(h.rect)"
      />
      <div v-for="(r, i) in flashRects" :key="'f' + i" class="mark mark--flash" :style="pct(r)" />
      <div
        v-for="(r, i) in searchRects"
        :key="'s' + i"
        class="mark mark--search"
        :class="{ 'is-active': r.active }"
        :style="pct(r.rect)"
      />
    </div>
    <div ref="textHost" class="pdf-page__text" />
    <div v-if="deletable && deleteButton" class="pdf-page__deletes">
      <button
        type="button"
        class="mark__delete"
        :style="deleteButton.style"
        title="Delete this highlighted passage"
        aria-label="Delete capture"
        @pointerdown.stop
        @click.stop="onDelete"
      >
        ×
      </button>
    </div>
    <div v-if="caret && anchor" class="caret" :style="pct(caret)" />
    <div v-if="error" class="pdf-page__error">{{ error }}</div>
    <div v-if="!active" class="pdf-page__num">{{ pageNumber }}</div>
  </div>
</template>

<style scoped>
.pdf-page {
  position: relative;
  margin: 0 auto;
  background: #fff;
  box-shadow: 0 1px 3px rgb(0 0 0 / 0.12), 0 0 0 1px rgb(0 0 0 / 0.04);
  --scale-round-x: 1px;
  --scale-round-y: 1px;
}
.pdf-page__canvas,
.pdf-page__canvas :deep(canvas) {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.pdf-page__detail {
  position: absolute;
  inset: 0;
  overflow: clip;
  pointer-events: none;
}
.pdf-page__detail :deep(canvas) {
  position: absolute; /* placed by renderDetail, in page percentages */
}
.pdf-page__text {
  position: absolute;
  inset: 0;
  overflow: clip;
}
.pdf-page__marks {
  position: absolute;
  inset: 0;
  pointer-events: none;
  mix-blend-mode: multiply;
}
.mark {
  position: absolute;
  border-radius: 2px;
}
.mark--saved {
  background: var(--capture-hl);
}
.mark--flash {
  background: var(--capture-flash);
  animation: flash 1.2s ease-out forwards;
}
/* Find-in-document matches: amber, distinct from golden saved captures. */
.mark--search {
  background: rgb(255 152 0 / 0.35);
}
.mark--search.is-active {
  background: rgb(255 152 0 / 0.55);
  box-shadow: 0 0 0 1px rgb(255 152 0 / 0.75);
}
.pdf-page__deletes {
  position: absolute;
  inset: 0;
  z-index: 5; /* above the page-number / error overlays, which would swallow the click */
  pointer-events: none;
}
/* The passage the × would delete. */
.mark--saved.is-target {
  background: rgb(255 196 0 / 0.5);
  box-shadow: 0 0 0 1px rgb(214 150 0 / 0.55);
}
.mark__delete {
  position: absolute;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: var(--danger);
  color: #fff;
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
  pointer-events: auto;
  transform: translate(-50%, -50%);
  box-shadow: var(--shadow-sm);
}
.mark__delete:hover {
  filter: brightness(1.1);
}
/* The global button:active rule replaces `transform`, which would drop the
   centring and make the button jump out from under the pointer mid-press
   (so the click never lands). Keep the centring and add the press scale. */
.mark__delete:active {
  transform: translate(-50%, -50%) scale(0.92);
}
.mark__delete:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
@keyframes flash {
  0% {
    background: var(--capture-flash);
  }
  100% {
    background: var(--capture-hl);
  }
}
.caret {
  position: absolute;
  z-index: 3;
  width: 2px !important;
  margin-left: -1px;
  background: var(--accent);
  border-radius: 1px;
  pointer-events: none;
  animation: blink 1s steps(2, start) infinite;
}
.caret::before {
  content: '';
  position: absolute;
  top: -4px;
  left: -3px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
}
@keyframes blink {
  to {
    opacity: 0.35;
  }
}
.pdf-page__num,
.pdf-page__error {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: grid;
  place-items: center;
  color: #b3b3b3;
  font-size: 13px;
  pointer-events: none; /* informational only; never blocks text or buttons */
}
.pdf-page__error {
  color: var(--danger);
}
</style>
