<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { pdfjs, getPageText, type PDFDocumentProxy } from './pdfjs'
import type { NormRect } from '../../knowledge/models'
import type { PdfPosition } from './textSelection'

const props = defineProps<{
  doc: PDFDocumentProxy
  sourceId: string
  pageNumber: number
  /** CSS px per PDF unit (fit-to-width). */
  scale: number
  /** PDF-space page size. */
  size: { width: number; height: number }
  active: boolean
  /** Settled canvas zoom; the bitmap is rendered sharp for it. */
  renderZoom: number
  highlights: NormRect[]
  flashRects: NormRect[]
  anchor: PdfPosition | null
}>()

const emit = defineEmits<{
  ready: [page: number, pageEl: HTMLElement, textDivs: HTMLElement[]]
  teardown: [page: number]
  measured: [page: number, size: { width: number; height: number }]
}>()

const MAX_CANVAS_PIXELS = 12_000_000

const pageEl = ref<HTMLElement | null>(null)
const canvasHost = ref<HTMLElement | null>(null)
const textHost = ref<HTMLElement | null>(null)
const caret = ref<NormRect | null>(null)
const error = ref<string | null>(null)

let renderTask: ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['render']> | null = null
const textLayer = shallowRef<InstanceType<typeof pdfjs.TextLayer> | null>(null)
let textLayerScale = 0
let renderedKey = ''
let generation = 0

const cssW = computed(() => props.size.width * props.scale)
const cssH = computed(() => props.size.height * props.scale)

async function render() {
  const gen = ++generation
  try {
    const page = await props.doc.getPage(props.pageNumber)
    if (gen !== generation) return
    const base = page.getViewport({ scale: 1 })
    if (Math.abs(base.width - props.size.width) > 0.5 || Math.abs(base.height - props.size.height) > 0.5) {
      emit('measured', props.pageNumber, { width: base.width, height: base.height })
    }
    const viewport = page.getViewport({ scale: props.scale })

    // Bitmap resolution follows the settled zoom so text stays crisp, capped by memory.
    let outputScale = (window.devicePixelRatio || 1) * Math.max(0.5, props.renderZoom)
    const maxScale = Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height))
    outputScale = Math.min(outputScale, maxScale)
    const key = `${props.scale}:${outputScale.toFixed(3)}`
    if (key !== renderedKey) {
      const canvas = document.createElement('canvas')
      canvas.width = Math.floor(viewport.width * outputScale)
      canvas.height = Math.floor(viewport.height * outputScale)
      renderTask?.cancel()
      renderTask = page.render({
        canvas,
        viewport,
        transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined,
      })
      await renderTask.promise
      renderTask = null
      if (gen !== generation || !canvasHost.value) return
      // Swap only when the new bitmap is ready: no blank flash while re-rendering.
      canvasHost.value.replaceChildren(canvas)
      renderedKey = key
    }

    if (!textLayer.value || textLayerScale !== props.scale) {
      const { content } = await getPageText(props.sourceId, props.pageNumber)
      if (gen !== generation || !textHost.value) return
      textLayer.value?.cancel()
      textHost.value.replaceChildren()
      const tl = new pdfjs.TextLayer({ textContentSource: content, container: textHost.value, viewport })
      await tl.render()
      if (gen !== generation) return
      textLayer.value = tl
      textLayerScale = props.scale
      emit('ready', props.pageNumber, pageEl.value!, tl.textDivs)
      updateCaret()
    }
    error.value = null
  } catch (e) {
    if (e instanceof Error && e.name === 'RenderingCancelledException') return
    console.error(e)
    error.value = 'Could not render page'
  }
}

function teardown() {
  generation++
  renderTask?.cancel()
  renderTask = null
  textLayer.value?.cancel()
  textLayer.value = null
  textLayerScale = 0
  renderedKey = ''
  canvasHost.value?.replaceChildren()
  textHost.value?.replaceChildren()
  emit('teardown', props.pageNumber)
}

watch(
  () => [props.active, props.scale, props.renderZoom] as const,
  ([active]) => (active ? render() : teardown()),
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
  >
    <div ref="canvasHost" class="pdf-page__canvas" />
    <div class="pdf-page__marks">
      <div v-for="(r, i) in highlights" :key="'h' + i" class="mark mark--saved" :style="pct(r)" />
      <div v-for="(r, i) in flashRects" :key="'f' + i" class="mark mark--flash" :style="pct(r)" />
    </div>
    <div ref="textHost" class="textLayer" />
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
  display: grid;
  place-items: center;
  color: #b3b3b3;
  font-size: 13px;
}
.pdf-page__error {
  color: var(--danger);
}
</style>
