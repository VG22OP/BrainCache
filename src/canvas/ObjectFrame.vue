<script setup lang="ts">
import { computed, ref } from 'vue'
import type { CanvasObject } from '../knowledge/models'
import { getObjectType } from './registry'
import { useCanvasView } from './canvasView'
import { useWorkspace } from '../stores/workspace'

const props = defineProps<{ object: CanvasObject; suspended: boolean; title: string }>()

const view = useCanvasView()
const ws = useWorkspace()
const def = computed(() => getObjectType(props.object.type))

// Live geometry while the user manipulates this object. Only this small frame
// re-renders per frame; the (possibly heavy) content component does not.
const live = ref<{ x: number; y: number; w: number; h: number } | null>(null)

const geom = computed(() => live.value ?? props.object)
const style = computed(() => ({
  transform: `translate3d(${geom.value.x}px, ${geom.value.y}px, 0)`,
  width: `${geom.value.w}px`,
  height: `${geom.value.h}px`,
  zIndex: props.object.z,
}))

function startManipulation(e: PointerEvent, kind: 'drag' | 'resize') {
  if (e.button !== 0) return
  e.preventDefault()
  e.stopPropagation()
  const el = e.currentTarget as HTMLElement
  el.setPointerCapture(e.pointerId)
  ws.bringToFront(props.object.id)
  const start = { cx: e.clientX, cy: e.clientY, ...props.object }
  const min = def.value.minSize
  let raf = 0
  let last: PointerEvent | null = null
  let began = false

  const apply = () => {
    raf = 0
    if (!last) return
    const dx = (last.clientX - start.cx) / view.camera.zoom
    const dy = (last.clientY - start.cy) / view.camera.zoom
    live.value =
      kind === 'drag'
        ? { x: start.x + dx, y: start.y + dy, w: start.w, h: start.h }
        : { x: start.x, y: start.y, w: Math.max(min.w, start.w + dx), h: Math.max(min.h, start.h + dy) }
  }
  const onMove = (ev: PointerEvent) => {
    if (!began) {
      // Don't flip into perf mode for a plain click on the header.
      if (Math.hypot(ev.clientX - start.cx, ev.clientY - start.cy) < 3) return
      began = true
      view.beginInteraction(kind, props.object.id)
    }
    last = ev
    if (!raf) raf = requestAnimationFrame(apply)
  }
  const onUp = () => {
    el.removeEventListener('pointermove', onMove)
    el.removeEventListener('pointerup', onUp)
    el.removeEventListener('pointercancel', onUp)
    if (raf) cancelAnimationFrame(raf)
    if (began) {
      apply()
      if (live.value) ws.updateObject(props.object.id, live.value)
      view.endInteraction()
    }
    live.value = null
  }
  el.addEventListener('pointermove', onMove)
  el.addEventListener('pointerup', onUp)
  el.addEventListener('pointercancel', onUp)
}

function onClose() {
  const isCapture = props.object.type === 'note' && props.object.data.captureId
  if (isCapture && !confirm('Delete this capture from your knowledge base? (Already-synced copies in Notion are kept.)')) return
  ws.removeObject(props.object.id)
}
</script>

<template>
  <div
    class="frame"
    :class="[`frame--${object.type}`, { 'is-live': live, 'is-suspended': suspended }]"
    :style="style"
    :data-object-id="object.id"
    @pointerdown="ws.bringToFront(object.id)"
  >
    <header class="frame__header" @pointerdown="startManipulation($event, 'drag')">
      <span class="frame__type">{{ def.label }}</span>
      <span class="frame__title" :title="title">{{ title }}</span>
      <slot name="header-extra" />
      <button class="frame__close" title="Remove from canvas" @pointerdown.stop @click="onClose">×</button>
    </header>
    <div class="frame__body">
      <component :is="def.component" :object="object" :suspended="suspended" />
      <div v-if="suspended" class="frame__placeholder">
        <span>{{ def.label }}</span>
        <strong>{{ title }}</strong>
      </div>
    </div>
    <div class="frame__resize" title="Resize" @pointerdown="startManipulation($event, 'resize')" />
  </div>
</template>

<style scoped>
.frame {
  position: absolute;
  left: 0;
  top: 0;
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  box-shadow: var(--shadow-md);
  overflow: hidden;
  contain: layout paint;
}
.frame.is-live {
  will-change: transform;
  box-shadow: var(--shadow-lg);
}
.frame__header {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 6px 0 10px;
  background: var(--surface-2);
  border-bottom: 1px solid var(--border);
  cursor: grab;
  user-select: none;
  touch-action: none;
}
.frame.is-live .frame__header {
  cursor: grabbing;
}
.frame__type {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--text-3);
}
.frame__title {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.frame__close {
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-3);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}
.frame__close:hover {
  background: var(--hover);
  color: var(--text);
}
.frame__body {
  position: relative;
  flex: 1;
  min-height: 0;
}
/* Drag performance mode: skip layout/paint of the content entirely while
   another object is being manipulated. DOM and scroll state are preserved. */
.frame.is-suspended .frame__body > :first-child {
  content-visibility: hidden;
}
.frame__placeholder {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  background: var(--suspended-bg);
  color: var(--suspended-fg);
  font-size: 12px;
  text-align: center;
  padding: 16px;
}
.frame__placeholder strong {
  font-size: 15px;
  font-weight: 600;
}
.frame__resize {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 16px;
  height: 16px;
  cursor: nwse-resize;
  touch-action: none;
  background: linear-gradient(135deg, transparent 50%, var(--border-strong) 50%, var(--border-strong) 60%, transparent 60%, transparent 70%, var(--border-strong) 70%, var(--border-strong) 80%, transparent 80%);
}
</style>
