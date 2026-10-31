<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import PdfPage from './PdfPage.vue'
import CaptureTargetPicker from '../../ui/knowledge/CaptureTargetPicker.vue'
import { acquireDocument, getPageText, releaseDocument, type PDFDocumentProxy, type PageTextItem } from './pdfjs'
import { comparePositions, extractText, hitTestPage, selectionRects, type PdfPosition } from './textSelection'
import type { NormRect, PdfObject } from '../../knowledge/models'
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

// When the width changes (resize, entering/leaving full screen) every page
// rescales; keep the same spot of the same page at the top of the view.
let anchorBeforeResize: { page: number; frac: number } | null = null
watch(
  cssWidth,
  () => {
    const el = scroller.value
    const pe = el?.querySelector<HTMLElement>(`.pdf-page[data-page="${currentPage.value}"]`)
    anchorBeforeResize = el && pe ? { page: currentPage.value, frac: (el.scrollTop + PAD - pe.offsetTop) / pe.offsetHeight } : null
  },
  { flush: 'pre' },
)
watch(
  cssWidth,
  () => {
    const a = anchorBeforeResize
    const pe = a && scroller.value?.querySelector<HTMLElement>(`.pdf-page[data-page="${a.page}"]`)
    if (a && pe) scroller.value!.scrollTop = pe.offsetTop - PAD + a.frac * pe.offsetHeight
  },
  { flush: 'post' },
)

function sizeOf(p: number) {
  return pageSizes.get(p) ?? defaultSize.value
}
function scaleOf(p: number) {
  return cssWidth.value / sizeOf(p).width
}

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
    await nextTick()
    scrollToPage(source.value?.lastPage ?? 1, 'instant')
  } catch (e) {
    console.error(e)
    error.value = e instanceof Error ? e.message : 'Could not open PDF'
  }
}
onMounted(load)
onBeforeUnmount(() => {
  io?.disconnect()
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

let scrollRaf = 0
function onScroll() {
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
  const m = new Map<number, NormRect[]>()
  for (const c of ws.captures.values()) {
    if (c.sourceId !== sourceId.value || c.locator.kind !== 'pdf') continue
    for (const r of c.locator.rects) {
      const list = m.get(r.page) ?? []
      list.push(r.rect)
      m.set(r.page, list)
    }
  }
  return m
})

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
watch(
  () => notes.reveal,
  (r) => {
    if (!r || r.sourceId !== sourceId.value || r.locator.kind !== 'pdf') return
    const first = r.locator.rects.find((x) => x.page === r.locator.page)
    const p = r.locator.page
    const offset = first ? first.rect.y * sizeOf(p).height * scaleOf(p) - 80 : 0
    scrollToPage(p, 'smooth', Math.max(0, offset))
    revealFlash.value = r.locator.rects
    setTimeout(() => (revealFlash.value = []), 1600)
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
          :size="sizeOf(p)"
          :active="nearPages.has(p)"
          :render-zoom="renderZoom"
          :highlights="savedRectsByPage.get(p) ?? []"
          :flash-rects="flashRectsByPage.get(p) ?? []"
          :anchor="anchorFor(p)"
          :style="{ marginBottom: `${GAP}px` }"
          @ready="(pg, el, divs) => pageDom.set(pg, { pageEl: el, textDivs: divs })"
          @teardown="(pg) => pageDom.delete(pg)"
          @measured="onPageMeasured"
        />
      </div>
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
