<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import PdfPage from './PdfPage.vue'
import PdfZoomControls from './PdfZoomControls.vue'
import CaptureTargetPicker from '../../ui/knowledge/CaptureTargetPicker.vue'
import { acquireDocument, getPageText, releaseDocument, type PDFDocumentProxy, type PageTextItem } from './pdfjs'
import { comparePositions, extractText, hitTestPage, selectionRects, type PdfPosition } from './textSelection'
import { usePdfZoom } from './usePdfZoom'
import type { ID, Locator, NormRect, PdfObject } from '../../knowledge/models'
import type { CaptureAdapter } from '../../capture/types'
import { useWorkspace } from '../../stores/workspace'
import { useCanvasView } from '../../canvas/canvasView'
import { useNotesMode } from '../../capture/notesMode'

const props = defineProps<{ object: PdfObject; suspended: boolean; fullscreen?: boolean }>()

const ws = useWorkspace()
const view = useCanvasView()
const notes = useNotesMode()

const PAD = 12
const GAP = 12
const SCROLLBAR = 16 // Windows scrollbars are ~15px
const FRAME_BORDER = 2 // the window frame's 1px border on each side

const sourceId = computed(() => props.object.data.sourceId)
const source = computed(() => ws.sources.get(sourceId.value))
const doc = shallowRef<PDFDocumentProxy | null>(null)
const error = ref<string | null>(null)
const scroller = ref<HTMLElement | null>(null)
const pageSizes = reactive(new Map<number, { width: number; height: number }>())
const defaultSize = ref({ width: 612, height: 792 })
const nearPages = reactive(new Set<number>())
const currentPage = ref(1)
const revealFlash = shallowRef<{ page: number; rect: NormRect }[]>([])

/** Live DOM of rendered pages, used for hit testing and precise rects. */
const pageDom = new Map<number, { pageEl: HTMLElement; textDivs: HTMLElement[] }>()

const pageCount = computed(() => doc.value?.numPages ?? 0)
const pageNumbers = computed(() => Array.from({ length: pageCount.value }, (_, i) => i + 1))
const cssWidth = computed(() => Math.max(120, props.object.w - PAD * 2 - SCROLLBAR - (props.fullscreen ? 0 : FRAME_BORDER)))

// Full screen sits outside the zoomed canvas, so render at 1:1 there.
const renderZoom = computed(() => (props.fullscreen ? 1 : view.settledZoom))

function sizeOf(p: number) {
  return pageSizes.get(p) ?? defaultSize.value
}

// ---------- Zoom ----------
const zoom = usePdfZoom({
  availableWidth: () => cssWidth.value,
  pageWidth: (p) => sizeOf(p).width,
})
const { fitMode, settledZoom: pdfSettledZoom, effectiveZoom, percent: zoomPercent, canZoomIn, canZoomOut } = zoom

/** Layout scale: fit width outside full screen, the chosen zoom inside it. */
function scaleOf(p: number) {
  return props.fullscreen ? effectiveZoom.value : cssWidth.value / sizeOf(p).width
}

/** Canvas bitmap scale: trails the layout scale while a zoom is settling. */
function renderScaleOf(p: number) {
  return props.fullscreen ? pdfSettledZoom.value : scaleOf(p)
}

// ---------- Reading position across zoom / resize / full screen ----------
interface ScrollAnchor {
  page: number
  fx: number
  fy: number
  vx: number
  vy: number
}

let pendingAnchorPoint: { x: number; y: number } | null = null
let layoutAnchor: ScrollAnchor | null = null

function captureAnchor(clientX?: number, clientY?: number): ScrollAnchor | null {
  const el = scroller.value
  if (!el) return null
  const box = el.getBoundingClientRect()
  const vx = clientX ?? box.left + box.width / 2
  const vy = clientY ?? box.top + box.height / 2
  let best: { page: number; rect: DOMRect; dist: number } | null = null
  for (const pe of el.querySelectorAll<HTMLElement>('.pdf-page')) {
    const r = pe.getBoundingClientRect()
    const dx = vx < r.left ? r.left - vx : vx > r.right ? vx - r.right : 0
    const dy = vy < r.top ? r.top - vy : vy > r.bottom ? vy - r.bottom : 0
    const dist = dy * 1000 + dx
    if (!best || dist < best.dist) best = { page: Number(pe.dataset.page), rect: r, dist }
  }
  if (!best) return null
  return {
    page: best.page,
    fx: (vx - best.rect.left) / best.rect.width,
    fy: (vy - best.rect.top) / best.rect.height,
    vx,
    vy,
  }
}

function restoreAnchor(a: ScrollAnchor | null) {
  const el = scroller.value
  const pe = a && el?.querySelector<HTMLElement>(`.pdf-page[data-page="${a.page}"]`)
  if (!a || !el || !pe) return
  const r = pe.getBoundingClientRect()
  el.scrollLeft += r.left + a.fx * r.width - a.vx
  el.scrollTop += r.top + a.fy * r.height - a.vy
}

const layoutKey = computed(() => {
  const s = sizeOf(currentPage.value)
  return `${props.fullscreen}:${cssWidth.value}:${effectiveZoom.value}:${fitMode.value}:${s.width}:${s.height}`
})

watch(
  layoutKey,
  () => {
    layoutAnchor = captureAnchor(pendingAnchorPoint?.x, pendingAnchorPoint?.y)
  },
  { flush: 'pre' },
)
watch(
  layoutKey,
  () => {
    restoreAnchor(layoutAnchor)
    layoutAnchor = null
    pendingAnchorPoint = null
    scheduleViewTick()
  },
  { flush: 'post' },
)

// ---------- Zoom actions ----------
let wheelRaf = 0
let wheelBase = 0
let wheelFactor = 1
let wheelPoint: { x: number; y: number } | null = null

function applyZoom(fn: () => void, x?: number, y?: number) {
  if (wheelRaf) {
    cancelAnimationFrame(wheelRaf)
    wheelRaf = 0
    wheelFactor = 1
    wheelPoint = null
  }
  const point = x != null && y != null ? { x, y } : null
  pendingAnchorPoint = point
  fn()
  nextTick(() => {
    if (pendingAnchorPoint === point) pendingAnchorPoint = null
  })
}

function zoomIn() {
  applyZoom(zoom.zoomIn)
}
function zoomOut() {
  applyZoom(zoom.zoomOut)
}
function resetZoom() {
  applyZoom(zoom.reset)
}
function fitWidth() {
  applyZoom(() => zoom.fitWidth(currentPage.value))
}

// On the window, not the scroller: Ctrl+wheel over the header or the controls
// must zoom the PDF too, or the browser would zoom the whole app instead.
function onWheel(e: WheelEvent) {
  if (!props.fullscreen || !(e.ctrlKey || e.metaKey)) return
  e.preventDefault()
  e.stopPropagation()
  if (!doc.value) return
  const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025))
  if (!wheelRaf) {
    wheelBase = effectiveZoom.value
    wheelFactor = 1
  }
  wheelFactor *= factor
  wheelPoint = { x: e.clientX, y: e.clientY }
  if (wheelRaf) return
  wheelRaf = requestAnimationFrame(() => {
    wheelRaf = 0
    const target = wheelBase * wheelFactor
    const p = wheelPoint
    wheelPoint = null
    applyZoom(() => zoom.setZoom(target), p?.x, p?.y)
  })
}

function onZoomKey(e: KeyboardEvent) {
  if (!props.fullscreen || !doc.value) return
  const t = e.target as HTMLElement | null
  if (t?.closest?.('input, textarea, [contenteditable]')) return
  const mod = e.ctrlKey || e.metaKey
  const key = e.key
  if (mod && (key === '+' || key === '=' || e.code === 'NumpadAdd')) {
    e.preventDefault()
    zoomIn()
  } else if (mod && (key === '-' || key === '_' || e.code === 'NumpadSubtract')) {
    e.preventDefault()
    zoomOut()
  } else if (mod && (key === '0' || e.code === 'Numpad0')) {
    e.preventDefault()
    resetZoom()
  } else if (!mod && !e.altKey && (key === '+' || key === '-')) {
    e.preventDefault()
    if (key === '+') zoomIn()
    else zoomOut()
  }
}

watch(
  () => props.fullscreen,
  (on) => {
    if (on) {
      zoom.onFullscreenEnter(currentPage.value)
      window.addEventListener('keydown', onZoomKey)
      window.addEventListener('wheel', onWheel, { passive: false })
    } else {
      window.removeEventListener('keydown', onZoomKey)
      window.removeEventListener('wheel', onWheel)
    }
  },
  { immediate: true },
)

// ---------- Loading ----------
let acquired = ''
async function load() {
  error.value = null
  try {
    const id = sourceId.value
    acquired = id
    const d = await acquireDocument(id, () => ws.getSourceFile(id))
    const first = await d.getPage(1)
    const vp = first.getViewport({ scale: 1 })
    defaultSize.value = { width: vp.width, height: vp.height }
    doc.value = d
    const last = source.value?.type === 'pdf' ? source.value.lastPage : 1
    if (props.fullscreen && fitMode.value) zoom.fitWidth(last)
    await nextTick()
    const reveal = notes.reveal
    if (pendingReveal) {
      applyPendingReveal()
    } else if (reveal && reveal.sourceId === sourceId.value && reveal.locator.kind === 'pdf') {
      if (!applyReveal(reveal)) {
        pendingReveal = null
        scrollToPage(last, 'instant')
      }
    } else {
      scrollToPage(last, 'instant')
    }
  } catch (e) {
    console.error(e)
    error.value = e instanceof Error ? e.message : 'Could not open PDF'
  }
}
onMounted(load)
onBeforeUnmount(() => {
  io?.disconnect()
  cancelAnimationFrame(scrollRaf)
  clearTimeout(viewTimer)
  if (wheelRaf) cancelAnimationFrame(wheelRaf)
  window.removeEventListener('keydown', onZoomKey)
  window.removeEventListener('wheel', onWheel)
  if (acquired) releaseDocument(acquired)
})

// ---------- Virtualization ----------
let io: IntersectionObserver | null = null
watch(
  () => [scroller.value, pageCount.value] as const,
  async ([el, n]) => {
    io?.disconnect()
    if (!el || !n) return
    await nextTick()
    io = new IntersectionObserver(
      (entries) => {
        // Suspension (content-visibility: hidden) makes every page report as
        // not intersecting; keep the rendered pages so restoring costs nothing.
        if (props.suspended) return
        for (const e of entries) {
          const p = Number((e.target as HTMLElement).dataset.page)
          if (e.isIntersecting) nearPages.add(p)
          else nearPages.delete(p)
        }
      },
      { root: el, rootMargin: '100% 0px' },
    )
    for (const pe of el.querySelectorAll<HTMLElement>('.pdf-page')) io.observe(pe)
  },
)

// Tells pages the view has settled, so they can sharpen what's now visible.
const viewTick = ref(0)
let viewTimer: number | undefined
function scheduleViewTick() {
  clearTimeout(viewTimer)
  if (props.fullscreen) viewTimer = window.setTimeout(() => viewTick.value++, 120)
}

let scrollRaf = 0
function onScroll() {
  scheduleViewTick()
  if (scrollRaf) return
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0
    const el = scroller.value
    if (!el) return
    const probe = el.scrollTop + el.clientHeight * 0.3
    let p = 1
    for (const pe of el.querySelectorAll<HTMLElement>('.pdf-page')) {
      if (pe.offsetTop <= probe) p = Number(pe.dataset.page)
      else break
    }
    if (p !== currentPage.value) {
      currentPage.value = p
      ws.setSourceLastPage(sourceId.value, p)
    }
  })
}

function scrollToPage(p: number, behavior: ScrollBehavior = 'smooth', offsetWithinPage = 0) {
  const el = scroller.value
  const pe = el?.querySelector<HTMLElement>(`.pdf-page[data-page="${p}"]`)
  if (!el || !pe) return
  el.scrollTo({ top: pe.offsetTop - PAD + offsetWithinPage, behavior })
  currentPage.value = p
}

function onPageMeasured(p: number, size: { width: number; height: number }) {
  pageSizes.set(p, size)
}

// ---------- Highlights ----------
const savedRectsByPage = computed(() => {
  const m = new Map<number, { id: string; rect: NormRect }[]>()
  for (const c of ws.captures.values()) {
    if (c.sourceId !== sourceId.value || c.locator.kind !== 'pdf') continue
    for (const r of c.locator.rects) {
      const list = m.get(r.page) ?? []
      list.push({ id: c.id, rect: r.rect })
      m.set(r.page, list)
    }
  }
  return m
})

async function deleteCapture(captureId: string) {
  await ws.deleteCapture(captureId)
}

const flashRectsByPage = computed(() => {
  const m = new Map<number, NormRect[]>()
  const f = notes.flash
  const rects = [...(f?.objectId === props.object.id && f.locator.kind === 'pdf' ? f.locator.rects : []), ...revealFlash.value]
  for (const r of rects) {
    const list = m.get(r.page) ?? []
    list.push(r.rect)
    m.set(r.page, list)
  }
  return m
})

function anchorFor(p: number): PdfPosition | null {
  const a = notes.anchor
  if (!a || a.objectId !== props.object.id) return null
  const pos = a.pos as PdfPosition
  return pos.page === p ? pos : null
}

// ---------- Notes Mode adapter ----------
async function pageItems(from: number, to: number) {
  const m = new Map<number, PageTextItem[]>()
  for (let p = from; p <= to; p++) m.set(p, (await getPageText(sourceId.value, p)).items)
  return m
}

const adapter: CaptureAdapter<PdfPosition> = {
  objectId: props.object.id,
  source: () => source.value,
  hitTest(x, y) {
    for (const [page, d] of pageDom) {
      const r = d.pageEl.getBoundingClientRect()
      if (y >= r.top && y <= r.bottom && x >= r.left - 40 && x <= r.right + 40) {
        return hitTestPage(page, d.textDivs, x, y)
      }
    }
    return null
  },
  async resolve(a, b) {
    const [start, end] = comparePositions(a, b) <= 0 ? [a, b] : [b, a]
    if (comparePositions(start, end) === 0) return null
    const items = await pageItems(start.page, end.page)
    const text = extractText(start, end, items)
    if (!text) return null
    const rects = selectionRects(start, end, items, (p) => pageDom.get(p) ?? null, sizeOf)
    return {
      text,
      locator: { kind: 'pdf', page: start.page, endPage: end.page, start, end, rects },
    }
  },
}

function onPointerDown(e: PointerEvent) {
  if (!notes.enabled || e.button !== 0) return
  // Notes Mode owns clicks on the page: no native selection, no drag.
  e.preventDefault()
  window.getSelection()?.removeAllRanges()
  notes.handlePoint(adapter, e.clientX, e.clientY, e.shiftKey)
}

// ---------- Reveal (note → exact place in the book) ----------
let pendingReveal: { page: number; offset: number; rects: { page: number; rect: NormRect }[] } | null = null

/** Scroll to a capture's page; if the document is still loading, remember it. */
function applyReveal(r: { sourceId: ID; locator: Locator }): boolean {
  if (r.sourceId !== sourceId.value || r.locator.kind !== 'pdf') return false
  const p = r.locator.page
  const first = r.locator.rects.find((x) => x.page === p)
  const offset = first ? Math.max(0, first.rect.y * sizeOf(p).height * scaleOf(p) - 80) : 0
  const el = scroller.value
  const pe = el?.querySelector<HTMLElement>(`.pdf-page[data-page="${p}"]`)
  if (!el || !pe) {
    pendingReveal = { page: p, offset, rects: r.locator.rects }
    return false
  }
  pendingReveal = null
  scrollToPage(p, 'smooth', offset)
  revealFlash.value = r.locator.rects
  setTimeout(() => (revealFlash.value = []), 1600)
  return true
}

function applyPendingReveal() {
  const r = pendingReveal
  if (!r) return false
  pendingReveal = null
  scrollToPage(r.page, 'smooth', r.offset)
  revealFlash.value = r.rects
  setTimeout(() => (revealFlash.value = []), 1600)
  return true
}

watch(
  () => notes.reveal,
  (r) => {
    if (r) applyReveal(r)
  },
)

function step(delta: number) {
  scrollToPage(Math.min(pageCount.value, Math.max(1, currentPage.value + delta)))
}

// ---------- Go to page ----------
// While the field is being edited, scrolling must not overwrite what's typed.
const pageDraft = ref<string | null>(null)
const pageInvalid = ref(false)

function goToPage(p: number) {
  // Long smooth scrolls through a big book are slow; jump far, glide near.
  const far = Math.abs(p - currentPage.value) > 3
  scrollToPage(p, far ? 'instant' : 'smooth')
}

function onPageKey(e: KeyboardEvent) {
  const input = e.target as HTMLInputElement
  if (e.key === 'Enter') {
    const p = Number(pageDraft.value ?? input.value)
    if (!Number.isInteger(p) || p < 1 || p > pageCount.value) {
      pageInvalid.value = true
      setTimeout(() => (pageInvalid.value = false), 400)
      input.select()
      return
    }
    goToPage(p)
    pageDraft.value = null
    input.blur()
  } else if (e.key === 'Escape') {
    pageDraft.value = null
    input.blur()
  }
}
</script>

<template>
  <div class="pdf" :class="{ 'is-notes-mode': notes.enabled }">
    <div v-if="error" class="pdf__error">
      <strong>Couldn't open this PDF</strong>
      <span>{{ error }}</span>
      <button @click="load">Retry</button>
    </div>
    <div v-else-if="!doc" class="pdf__loading">Opening…</div>
    <template v-else>
      <div
        ref="scroller"
        class="pdf__scroller"
        data-scrollable
        :style="{ padding: `${PAD}px` }"
        @scroll.passive="onScroll"
        @pointerdown="onPointerDown"
      >
        <PdfPage
          v-for="p in pageNumbers"
          :key="p"
          :doc="doc"
          :source-id="sourceId"
          :page-number="p"
          :scale="scaleOf(p)"
          :render-scale="renderScaleOf(p)"
          :size="sizeOf(p)"
          :active="nearPages.has(p)"
          :render-zoom="renderZoom"
          :highlights="savedRectsByPage.get(p) ?? []"
          :flash-rects="flashRectsByPage.get(p) ?? []"
          :anchor="anchorFor(p)"
          :deletable="notes.enabled"
          :detail="!!fullscreen"
          :view-tick="viewTick"
          :style="{ marginBottom: `${GAP}px` }"
          @ready="(pg, el, divs) => pageDom.set(pg, { pageEl: el, textDivs: divs })"
          @teardown="(pg) => pageDom.delete(pg)"
          @measured="onPageMeasured"
          @delete-capture="deleteCapture"
        />
      </div>
      <PdfZoomControls
        v-if="fullscreen"
        class="pdf__zoom"
        :percent="zoomPercent"
        :can-zoom-in="canZoomIn"
        :can-zoom-out="canZoomOut"
        :fit="fitMode"
        @zoom-in="zoomIn"
        @zoom-out="zoomOut"
        @reset="resetZoom"
        @fit-width="fitWidth"
      />
      <div class="pdf__nav" @pointerdown.stop>
        <button title="Previous page" @click="step(-1)">‹</button>
        <label class="pdf__page" title="Go to page: type a number, press Enter">
          <input
            :class="{ invalid: pageInvalid }"
            :value="pageDraft ?? currentPage"
            :style="{ width: `${String(pageCount).length + 1}ch` }"
            inputmode="numeric"
            aria-label="Page number"
            @focus="($event.target as HTMLInputElement).select()"
            @input="pageDraft = ($event.target as HTMLInputElement).value.replace(/\D/g, '')"
            @keydown.stop="onPageKey"
            @blur="pageDraft = null"
          />
          <span>/ {{ pageCount }}</span>
        </label>
        <button title="Next page" @click="step(1)">›</button>
        <CaptureTargetPicker :source-id="sourceId" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.pdf {
  position: absolute;
  inset: 0;
  background: var(--pdf-bg);
}
.pdf__scroller {
  position: absolute;
  inset: 0;
  overflow: auto;
  overscroll-behavior: contain;
}
.pdf.is-notes-mode .pdf__scroller {
  cursor: text;
}
.pdf.is-notes-mode :deep(.textLayer span) {
  user-select: none;
  cursor: text;
}
.pdf__zoom {
  position: absolute;
  top: 10px;
  right: 24px;
  z-index: 2;
}
.pdf__nav {
  position: absolute;
  bottom: 10px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 8px;
  background: var(--surface);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-sm);
  font-size: 12px;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}
.pdf__nav button {
  width: 24px;
  height: 22px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text);
  font-size: 16px;
  cursor: pointer;
}
.pdf__nav button:hover {
  background: var(--hover);
}
.pdf__page {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 0 4px;
  cursor: text;
}
.pdf__page input {
  min-width: 3ch;
  height: 22px;
  padding: 0 4px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: var(--hover);
  color: var(--text);
  font: inherit;
  text-align: center;
  outline: none;
}
.pdf__page input:hover {
  border-color: var(--border);
}
.pdf__page input:focus {
  border-color: var(--accent);
  background: var(--surface);
}
.pdf__page input.invalid {
  border-color: var(--danger);
  animation: shake 0.3s;
}
@keyframes shake {
  25% { transform: translateX(-3px); }
  75% { transform: translateX(3px); }
}
.pdf__loading,
.pdf__error {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: var(--text-2);
  font-size: 13px;
  padding: 24px;
  text-align: center;
}
.pdf__error button {
  margin-top: 6px;
}
</style>
