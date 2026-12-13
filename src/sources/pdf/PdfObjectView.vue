<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import PdfPage from './PdfPage.vue'
import PdfZoomControls from './PdfZoomControls.vue'
import CaptureTargetPicker from '../../ui/knowledge/CaptureTargetPicker.vue'
import { acquireDocument, getPageText, releaseDocument, type PDFDocumentProxy, type PageTextItem } from './pdfjs'
import { comparePositions, extractText, findInPage, hitTestPage, selectionRects, type PdfPosition } from './textSelection'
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

function onFullscreenKey(e: KeyboardEvent) {
  if (!props.fullscreen || !doc.value) return
  const mod = e.ctrlKey || e.metaKey
  // Ctrl+F opens find from anywhere, even mid-typing in another field.
  if (mod && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault()
    e.stopPropagation()
    openFind()
    return
  }
  if (e.key === 'F3') {
    e.preventDefault()
    if (find.open) stepMatch(e.shiftKey ? -1 : 1)
    else openFind()
    return
  }
  const t = e.target as HTMLElement | null
  if (t?.closest?.('input, textarea, [contenteditable]')) return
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
  } else if (!mod && !e.altKey && (key === 'ArrowDown' || key === 'ArrowRight')) {
    e.preventDefault()
    step(1)
  } else if (!mod && !e.altKey && (key === 'ArrowUp' || key === 'ArrowLeft')) {
    e.preventDefault()
    step(-1)
  }
}

// Find state has to exist before the immediate fullscreen watch below runs:
// a windowed mount executes its else-branch (closeFind) during setup, before
// any code further down in this file has run.
const find = reactive({
  open: false,
  query: '',
  matches: [] as FindMatch[],
  active: -1,
  scanning: false,
})
const findInput = ref<HTMLInputElement | null>(null)
let findGen = 0
let findTimer: number | undefined

watch(
  () => props.fullscreen,
  (on) => {
    if (on) {
      zoom.onFullscreenEnter(currentPage.value)
      window.addEventListener('keydown', onFullscreenKey)
      window.addEventListener('wheel', onWheel, { passive: false })
    } else {
      closeFind()
      window.removeEventListener('keydown', onFullscreenKey)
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
  findGen++
  clearTimeout(findTimer)
  window.removeEventListener('keydown', onFullscreenKey)
  window.removeEventListener('keydown', onSelectionCaptureKey)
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

// ---------- Select text, press S: capture without Notes Mode ----------
/**
 * Map a DOM selection endpoint to a caret position in the PDF's text. Reads
 * the rendered text layer, so it is zoom-safe like Notes Mode: the position
 * stores page/item/offset, never pixels.
 */
function endpointToPosition(range: Range, end: boolean): PdfPosition | null {
  const node = end ? range.endContainer : range.startContainer
  const offset = end ? range.endOffset : range.startOffset
  // Usual case (drag, double/triple click): the endpoint sits inside one
  // page's text layer. Map it to the span (== item) and the characters
  // between the span's start and the caret.
  for (const [page, d] of pageDom) {
    if (node !== d.pageEl && !d.pageEl.contains(node)) continue
    for (let i = 0; i < d.textDivs.length; i++) {
      const div = d.textDivs[i]
      if (node !== div && !div.contains(node)) continue
      const text = div.firstChild
      if (!text || text.nodeType !== Node.TEXT_NODE) return { page, item: i, offset: 0 }
      const r = document.createRange()
      r.setStart(text, 0)
      try {
        r.setEnd(node, offset)
      } catch {
        return { page, item: i, offset: 0 }
      }
      return { page, item: i, offset: r.toString().length }
    }
    break // inside a page but outside its text spans
  }
  // Element-level endpoint (e.g. Ctrl+A): the first/last span the range
  // touches, in document order regardless of render order.
  let hit: PdfPosition | null = null
  for (const [page, d] of pageDom) {
    for (let i = 0; i < d.textDivs.length; i++) {
      const div = d.textDivs[i]
      if (!range.intersectsNode(div)) continue
      const text = div.firstChild
      const len = text?.nodeType === Node.TEXT_NODE ? (text.textContent?.length ?? 0) : 0
      const pos: PdfPosition = { page, item: i, offset: end ? len : 0 }
      if (!hit) hit = pos
      else if (end ? comparePositions(pos, hit) > 0 : comparePositions(pos, hit) < 0) hit = pos
    }
  }
  return hit
}

/** Select text with the cursor, press S: save it like a Notes Mode capture. */
async function onSelectionCaptureKey(e: KeyboardEvent) {
  if ((e.key !== 's' && e.key !== 'S') || e.ctrlKey || e.metaKey || e.altKey) return
  if (!doc.value || notes.capturing) return
  const t = e.target as HTMLElement | null
  if (t?.closest?.('input, textarea, [contenteditable]')) return
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || !sel.rangeCount) return
  const range = sel.getRangeAt(0)
  const host = scroller.value
  if (!host || !(host.contains(range.startContainer) || host.contains(range.endContainer))) return
  const a = endpointToPosition(range, false)
  const b = endpointToPosition(range, true)
  if (!a || !b) return // the selection reaches outside this document's text
  e.preventDefault()
  const resolved = await adapter.resolve(a, b)
  if (!resolved) return
  await notes.captureResolved(adapter, resolved)
  // The saved highlight and the flash replace the native selection.
  window.getSelection()?.removeAllRanges()
}

onMounted(() => window.addEventListener('keydown', onSelectionCaptureKey))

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

// ---------- Find in document (full screen) ----------
interface FindMatch {
  page: number
  start: PdfPosition
  end: PdfPosition
  rects: { page: number; rect: NormRect }[]
}

watch(
  () => find.query,
  () => {
    clearTimeout(findTimer)
    findTimer = window.setTimeout(runFind, 180)
  },
)

/** Scan every page forward from the reader's position, wrapping to the end. */
async function runFind() {
  const gen = ++findGen
  const q = find.query.trim()
  find.matches = []
  find.active = -1
  find.scanning = !!q && pageCount.value > 0
  if (!find.scanning) return
  const n = pageCount.value
  const pagesText = new Map<number, PageTextItem[]>()
  const from = currentPage.value
  for (let k = 0; k < n; k++) {
    if (gen !== findGen) return
    const p = ((from - 1 + k) % n) + 1
    let items: PageTextItem[]
    try {
      items = (await getPageText(sourceId.value, p)).items
    } catch {
      continue
    }
    if (gen !== findGen) return
    pagesText.set(p, items)
    for (const { start, end } of findInPage(p, items, q)) {
      find.matches.push({
        page: p,
        start,
        end,
        rects: selectionRects(start, end, pagesText, (pg) => pageDom.get(pg) ?? null, sizeOf),
      })
    }
    // Reveal the first hit as soon as it exists; later hits just fill the count.
    if (find.active < 0 && find.matches.length) {
      find.active = 0
      revealMatch(find.matches[0])
    }
  }
  if (gen === findGen) find.scanning = false
}

function revealMatch(m: FindMatch) {
  const first = m.rects.find((r) => r.page === m.page)
  const offset = first ? Math.max(0, first.rect.y * sizeOf(m.page).height * scaleOf(m.page) - 80) : 0
  // A smooth glide across dozens of pages churns rendering for nothing.
  const far = Math.abs(m.page - currentPage.value) > 3
  scrollToPage(m.page, far ? 'instant' : 'smooth', offset)
}

function stepMatch(dir: 1 | -1) {
  if (!find.matches.length) return
  find.active = (find.active + dir + find.matches.length) % find.matches.length
  revealMatch(find.matches[find.active])
}

function openFind() {
  find.open = true
  nextTick(() => {
    const el = findInput.value
    if (el) {
      el.focus()
      el.select()
    }
  })
}

function closeFind() {
  findGen++
  clearTimeout(findTimer)
  find.open = false
  find.query = ''
  find.matches = []
  find.active = -1
  find.scanning = false
}

/** Keys inside the find box: Enter/Shift+Enter walk matches, Esc closes. */
function onFindKey(e: KeyboardEvent) {
  if (e.key === 'Enter') {
    e.preventDefault()
    stepMatch(e.shiftKey ? -1 : 1)
  } else if (e.key === 'Escape') {
    e.preventDefault()
    closeFind()
  }
}

const findRectsByPage = computed(() => {
  const m = new Map<number, { rect: NormRect; active: boolean }[]>()
  for (let i = 0; i < find.matches.length; i++) {
    for (const r of find.matches[i].rects) {
      const list = m.get(r.page) ?? []
      list.push({ rect: r.rect, active: i === find.active })
      m.set(r.page, list)
    }
  }
  return m
})

// ---------- Go to page ----------
// While the field is being edited, scrolling must not overwrite what's typed.
const pageDraft = ref<string | null>(null)
const pageInvalid = ref(false)
/** Digit count the page field must fit: grows for multi-digit pages and while typing. */
const pageFieldDigits = computed(() => Math.max(3, String(pageDraft.value ?? currentPage.value).length))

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
          :search-rects="findRectsByPage.get(p) ?? []"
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
        @find="openFind"
      />
      <div v-if="fullscreen && find.open" class="pdf__find" @pointerdown.stop>
        <input
          ref="findInput"
          v-model="find.query"
          type="text"
          placeholder="Find in document"
          aria-label="Find in document"
          spellcheck="false"
          @keydown.stop="onFindKey"
        />
        <span class="pdf__find__count" :class="{ empty: !find.scanning && find.query && !find.matches.length }">
          <template v-if="find.scanning">Searching…</template>
          <template v-else-if="find.query && !find.matches.length">No matches</template>
          <template v-else-if="find.matches.length">{{ find.active + 1 }} / {{ find.matches.length }}</template>
        </span>
        <button type="button" title="Previous match (Shift+Enter)" :disabled="!find.matches.length" @click="stepMatch(-1)">↑</button>
        <button type="button" title="Next match (Enter)" :disabled="!find.matches.length" @click="stepMatch(1)">↓</button>
        <button type="button" title="Close (Esc)" @click="closeFind">×</button>
      </div>
      <div class="pdf__nav" @pointerdown.stop>
        <button title="Previous page" @click="step(-1)">‹</button>
        <label class="pdf__page" title="Go to page: type a number, press Enter">
          <input
            :class="{ invalid: pageInvalid }"
            :value="pageDraft ?? currentPage"
            :style="{ width: `calc(${pageFieldDigits}ch + 10px)` }"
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
.pdf__find {
  position: absolute;
  top: 10px;
  left: 24px;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: 10px;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-lg);
  font-size: 13px;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.pdf__find input {
  height: 30px;
  width: 190px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: var(--hover);
  color: var(--text);
  font: inherit;
  outline: none;
}
.pdf__find input:focus {
  border-color: var(--accent);
  background: var(--surface);
}
.pdf__find__count {
  min-width: 68px;
  text-align: center;
  white-space: nowrap;
}
.pdf__find__count.empty {
  color: var(--danger);
}
.pdf__find button {
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text);
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
}
.pdf__find button:hover:not(:disabled) {
  background: var(--hover);
}
.pdf__find button:disabled {
  opacity: 0.45;
  cursor: default;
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
  /* Border-box: the width must cover the 8px padding and 2px border too,
     or multi-digit page numbers clip (2 and 3 digits alike). */
  min-width: calc(3ch + 10px);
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
