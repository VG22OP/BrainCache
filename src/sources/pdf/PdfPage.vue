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
  anchor: PdfPosition | null
  /** Show delete buttons on saved highlights (Notes Mode). */
  deletable: boolean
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

/** The saved capture under the pointer, if any. */
const hovered = ref<{ id: string; rect: NormRect } | null>(null)

function onPointerMove(e: PointerEvent) {
  if (!props.deletable) return
  // Keep the button alive while the pointer is on it, even though it sits
  // partly outside the highlight rectangle.
  if ((e.target as HTMLElement).closest?.('.mark__delete')) return
  const box = pageEl.value?.getBoundingClientRect()
  if (!box) return
  const x = (e.clientX - box.left) / box.width
  const y = (e.clientY - box.top) / box.height
  const hit = props.highlights.find(
    (h) => x >= h.rect.x && x <= h.rect.x + h.rect.w && y >= h.rect.y && y <= h.rect.y + h.rect.h,
  )
  if (!hit) {
    if (hovered.value) hovered.value = null
  } else if (hovered.value?.id !== hit.id || hovered.value.rect !== hit.rect) {
    hovered.value = { id: hit.id, rect: hit.rect }
  }
}

function onPointerLeave() {
  hovered.value = null
}

function onDelete() {
  const h = hovered.value
  if (!h) return
  hovered.value = null
  emit('delete-capture', h.id)
}

watch(
  () => props.deletable,
  (on) => {
    if (!on) hovered.value = null
  },
)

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
    let outputScale = (window.devicePixelRatio || 1) * Math.max(0.5, props.renderZoom)
    const maxScale = Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height))
    outputScale = Math.min(outputScale, maxScale)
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

function teardown() {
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
const deleteStyle = (r: NormRect) => ({
  left: `${(r.x + r.w) * 100}%`,
  top: `${r.y * 100}%`,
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
    <div class="pdf-page__marks">
      <div v-for="(h, i) in highlights" :key="'h' + i" class="mark mark--saved" :style="pct(h.rect)" />
      <div v-for="(r, i) in flashRects" :key="'f' + i" class="mark mark--flash" :style="pct(r)" />
    </div>
    <div ref="textHost" class="pdf-page__text" />
    <div v-if="deletable && hovered" class="pdf-page__deletes">
      <button
        type="button"
        class="mark__delete"
        :style="deleteStyle(hovered.rect)"
        title="Delete capture"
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
.pdf-page__deletes {
  position: absolute;
  inset: 0;
  z-index: 2;
  pointer-events: none;
}
.mark__delete {
  position: absolute;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: var(--danger);
  color: #fff;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  pointer-events: auto;
  transform: translate(-50%, -50%);
  box-shadow: var(--shadow-sm);
}
.mark__delete:hover {
  filter: brightness(1.1);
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
}
.pdf-page__error {
  color: var(--danger);
}
</style>
