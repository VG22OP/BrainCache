<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ObjectFrame from './ObjectFrame.vue'
import { getObjectType } from './registry'
import { useCanvasView } from './canvasView'
import { useWorkspace } from '../stores/workspace'
import { laser } from './laser'
import { formatTime } from '../sources/youtube/url'
import type { CanvasObject } from '../knowledge/models'

const emit = defineEmits<{ dropFiles: [files: File[], at: { x: number; y: number }] }>()

const view = useCanvasView()
const ws = useWorkspace()
const viewportEl = ref<HTMLElement | null>(null)
const laserEl = ref<HTMLCanvasElement | null>(null)

const GRID = 24

const sortedObjects = computed(() => [...ws.objects.values()])

const isManipulating = computed(() => view.interaction.kind === 'drag' || view.interaction.kind === 'resize')

function isSuspended(o: CanvasObject) {
  return (
    view.perfModeEnabled &&
    isManipulating.value &&
    view.interaction.objectId !== o.id &&
    getObjectType(o.type).heavy
  )
}

function titleFor(o: CanvasObject) {
  if (o.type === 'pdf') return ws.sources.get(o.data.sourceId)?.name ?? 'Missing PDF'
  if (o.type === 'youtube') return ws.sources.get(o.data.sourceId)?.name ?? 'Missing YouTube video'
  const cap = o.data.captureId ? ws.captures.get(o.data.captureId) : undefined
  if (cap) {
    if (cap.locator.kind === 'pdf') return `${cap.sourceName} · p. ${cap.locator.page}`
    if (cap.locator.kind === 'youtube') {
      return `${cap.sourceName} · ${cap.locator.untimed ? 'no timestamp' : formatTime(cap.locator.startTime)}`
    }
    return cap.sourceName
  }
  return 'Note'
}

const worldStyle = computed(() => ({
  transform: `translate3d(${view.camera.x}px, ${view.camera.y}px, 0) scale(${view.camera.zoom})`,
}))

// Dotted grid drawn by the viewport background: no DOM per dot, just two numbers per frame.
const gridStyle = computed(() => {
  let step = GRID * view.camera.zoom
  while (step < 12) step *= 2 // keep dots from turning into noise when zoomed out
  return {
    backgroundSize: `${step}px ${step}px`,
    backgroundPosition: `${view.camera.x}px ${view.camera.y}px`,
  }
})

// ---------- Panning ----------
let spaceHeld = false
function onPointerDown(e: PointerEvent) {
  const onBackground = e.target === viewportEl.value || (e.target as HTMLElement).classList.contains('world')
  if (onBackground && e.button === 0) ws.select(null)
  const wantsPan = e.button === 1 || (e.button === 0 && (onBackground || spaceHeld))
  if (!wantsPan) return
  e.preventDefault()
  const el = viewportEl.value!
  el.setPointerCapture(e.pointerId)
  let lx = e.clientX
  let ly = e.clientY
  view.beginInteraction('pan')
  const move = (ev: PointerEvent) => {
    view.panBy(ev.clientX - lx, ev.clientY - ly)
    lx = ev.clientX
    ly = ev.clientY
  }
  const up = () => {
    el.removeEventListener('pointermove', move)
    el.removeEventListener('pointerup', up)
    el.removeEventListener('pointercancel', up)
    view.endInteraction()
  }
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerup', up)
  el.addEventListener('pointercancel', up)
}

// ---------- Wheel: pan, or zoom with ctrl/⌘ (also trackpad pinch) ----------
function onWheel(e: WheelEvent) {
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault()
    const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025))
    view.zoomAt(e.clientX, e.clientY, view.camera.zoom * factor)
    return
  }
  // Let scrollable object content (a PDF) scroll natively.
  const scroller = (e.target as HTMLElement).closest('[data-scrollable]')
  if (scroller) return
  e.preventDefault()
  const k = e.deltaMode === 1 ? 16 : 1
  if (e.shiftKey && e.deltaX === 0) view.panBy(-e.deltaY * k, 0)
  else view.panBy(-e.deltaX * k, -e.deltaY * k)
}

function onKey(e: KeyboardEvent) {
  if (e.code === 'Space' && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
    spaceHeld = e.type === 'keydown'
  }
}

function onPointerMove(e: PointerEvent) {
  view.setPointer(e.clientX, e.clientY)
}

// ---------- File drop ----------
function onDrop(e: DragEvent) {
  e.preventDefault()
  const files = [...(e.dataTransfer?.files ?? [])].filter((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name))
  if (files.length) emit('dropFiles', files, view.screenToWorld(e.clientX, e.clientY))
}

watch(
  () => ({ ...view.camera }),
  (c) => ws.saveCamera(c),
)

let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  view.setViewport(viewportEl.value)
  laser.attach(laserEl.value!, viewportEl.value!)
  viewportEl.value!.addEventListener('wheel', onWheel, { passive: false })
  window.addEventListener('keydown', onKey)
  window.addEventListener('keyup', onKey)
  const el = viewportEl.value!
  const updateSize = () => {
    const r = el.getBoundingClientRect()
    view.setViewportSize(r.width, r.height)
  }
  updateSize()
  resizeObserver = new ResizeObserver(updateSize)
  resizeObserver.observe(el)
})
onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  view.setViewport(null)
  laser.detach()
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('keyup', onKey)
})
</script>

<template>
  <div
    ref="viewportEl"
    class="viewport"
    :class="{
      'is-manipulating': isManipulating,
      'is-panning': view.interaction.kind === 'pan',
      'is-animating': view.animatingLayout,
      'has-maximized': !!view.maximizedObjectId,
    }"
    :style="gridStyle"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @dragover.prevent
    @drop="onDrop"
  >
    <div class="world" :style="worldStyle">
      <ObjectFrame
        v-for="o in sortedObjects"
        :key="o.id"
        :object="o"
        :title="titleFor(o)"
        :suspended="isSuspended(o)"
      />
    </div>
    <canvas ref="laserEl" class="laser" aria-hidden="true" />
    <slot />
  </div>
</template>

<style scoped>
.viewport {
  position: absolute;
  inset: 0;
  overflow: hidden;
  background-color: var(--canvas-bg);
  background-image: radial-gradient(circle at 1px 1px, var(--canvas-dot) 1px, transparent 1.4px);
  touch-action: none;
  cursor: default;
}
.viewport.is-panning {
  cursor: grabbing;
}
/* A YouTube window maximized in place must cover the floating toolbar. */
.viewport.has-maximized {
  z-index: 40;
}
.world {
  position: absolute;
  left: 0;
  top: 0;
  width: 0;
  height: 0;
  transform-origin: 0 0;
  /* No permanent will-change: Chrome would keep the layer rasterized at its
     old scale and text would stay blurry after zooming. */
}
/* While anything is being manipulated, no content needs hit-testing or hover styles. */
.viewport.is-manipulating :deep(.frame__body),
.viewport.is-panning :deep(.frame__body) {
  pointer-events: none;
}
.laser {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.viewport.is-animating :deep(.frame) {
  transition: transform 380ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
</style>
