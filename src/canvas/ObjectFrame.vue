<script lang="ts">
let lastScanAt = 0
let scanBurst = 0
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { CanvasObject } from '../knowledge/models'
import { getObjectType } from './registry'
import { useCanvasView } from './canvasView'
import { useWorkspace } from '../stores/workspace'
import { useNotesMode } from '../capture/notesMode'
import { laser } from './laser'

const props = defineProps<{ object: CanvasObject; suspended: boolean; title: string }>()

const HEADER_H = 34

const view = useCanvasView()
const ws = useWorkspace()
const notes = useNotesMode()
const def = computed(() => getObjectType(props.object.type))

// Live geometry while the user manipulates this object. Only this small frame
// re-renders per frame; the (possibly heavy) content component does not.
const live = ref<{ x: number; y: number; w: number; h: number } | null>(null)

// Holographic scan-in when the frame first appears. Frames mounted in the same
// burst (initial load, Organize) get staggered so they materialize one by one.
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches
const materializing = ref(false)
const scanDelayMs = ref(0)
const scanDelay = computed(() => `${scanDelayMs.value}ms`)
const scanUp = ref(false)
const frameEl = ref<HTMLElement | null>(null)
let scanned = false

function scan() {
  if (reducedMotion) return
  const now = performance.now()
  scanBurst = now - lastScanAt < 50 ? scanBurst + 1 : 0
  lastScanAt = now
  scanDelayMs.value = Math.min(scanBurst, 10) * 90
  scanUp.value = scanBurst % 2 === 1 // consecutive windows alternate: down, up, down…
  if (!materializing.value && !scanned) {
    scanned = true
    materializing.value = true // first mount: start hidden, no flash
    return
  }
  // Drop the class for a frame so the CSS animations restart from zero.
  materializing.value = false
  requestAnimationFrame(() => requestAnimationFrame(() => (materializing.value = true)))
}
scan()
watch(() => view.holoScan, scan)

// The laser is drawn by the shared WebGL layer, not by this frame's DOM.
let stopLaser: (() => void) | null = null
function fireLaser() {
  stopLaser?.()
  stopLaser = frameEl.value ? laser.fire(frameEl.value, scanDelayMs.value, scanUp.value) : null
}
watch(materializing, (on) => on && fireLaser(), { flush: 'post' })
onMounted(() => materializing.value && fireLaser())
onBeforeUnmount(() => stopLaser?.())

function onAnimationEnd(e: AnimationEvent) {
  // Only the frame's own (longest) animation ends the effect, not a child's.
  if (e.target === e.currentTarget) materializing.value = false
}

const geom = computed(() => live.value ?? props.object)
const style = computed(() => {
  if (maximized.value && props.object.type === 'youtube') {
    // Stay inside the zoomed world (moving the iframe would reload it) and
    // cancel the camera transform so the window fills the viewport at 1:1.
    const z = view.camera.zoom
    const size = maximizedSize.value
    return {
      width: `${size.w}px`,
      height: `${size.h}px`,
      transform: `translate3d(${-view.camera.x / z}px, ${-view.camera.y / z}px, 0) scale(${1 / z})`,
      transformOrigin: '0 0',
      zIndex: 1000,
      '--scan-delay': scanDelay.value,
    }
  }
  return {
    ...(maximized.value ? {} : frameGeomStyle()),
    '--scan-delay': scanDelay.value,
  }
})
function frameGeomStyle() {
  return {
    transform: `translate3d(${geom.value.x}px, ${geom.value.y}px, 0)`,
    width: `${geom.value.w}px`,
    height: `${geom.value.h}px`,
    zIndex: props.object.z,
  }
}

function startManipulation(e: PointerEvent, kind: 'drag' | 'resize') {
  if (e.button !== 0 || maximized.value) return
  e.preventDefault()
  e.stopPropagation()
  const el = e.currentTarget as HTMLElement
  ws.bringToFront(props.object.id)
  ws.select(props.object.id)
  el.setPointerCapture(e.pointerId)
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
    if (kind === 'drag') {
      live.value = { x: start.x + dx, y: start.y + dy, w: start.w, h: start.h }
      return
    }
    const ratio = def.value.contentAspectRatio
    if (ratio) {
      // Keep the content at its natural aspect ratio; the header is extra.
      const delta = Math.max(dx, dy * ratio)
      const w = Math.max(min.w, start.w + delta)
      const h = Math.max(min.h, w / ratio + HEADER_H)
      live.value = { x: start.x, y: start.y, w, h }
      return
    }
    live.value = { x: start.x, y: start.y, w: Math.max(min.w, start.w + dx), h: Math.max(min.h, start.h + dy) }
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

// ---------- Maximize ----------
// Full screen: the frame is teleported out of the zoomed world into a fixed
// layer over the whole app. Vue moves the existing DOM (no remount), so the
// PDF keeps its document and rendered pages. The stored canvas geometry is
// untouched; the content just sees the screen size while maximized.
const maximized = ref(false)
const screenSize = ref({ w: window.innerWidth, h: window.innerHeight })

function onWindowResize() {
  screenSize.value = { w: window.innerWidth, h: window.innerHeight }
}
function onMaximizedKey(e: KeyboardEvent) {
  // Capture phase, before the app's Esc handling; a pending Notes Mode anchor
  // or a focused field (e.g. the page number) gets Esc first.
  const typing = (e.target as HTMLElement).closest?.('input, textarea, [contenteditable]')
  if (e.key === 'Escape' && !notes.anchor && !typing) {
    e.stopPropagation()
    maximized.value = false
  }
}
watch(maximized, (on) => {
  view.setMaximized(on && props.object.type === 'youtube' ? props.object.id : null)
  if (on) {
    onWindowResize()
    window.addEventListener('resize', onWindowResize)
    window.addEventListener('keydown', onMaximizedKey, true)
  } else {
    window.removeEventListener('resize', onWindowResize)
    window.removeEventListener('keydown', onMaximizedKey, true)
  }
})
onBeforeUnmount(() => {
  if (maximized.value) view.setMaximized(null)
  maximized.value = false
})

function toggleMaximize() {
  maximized.value = !maximized.value
  if (maximized.value) ws.bringToFront(props.object.id)
}
// Organizing the canvas returns the window to it.
watch(() => view.holoScan, () => (maximized.value = false))

/** What the content component sees: the screen size while maximized. */
const maximizedSize = computed(() => {
  if (props.object.type === 'youtube') {
    // The in-world maximize fills the canvas viewport, not the whole window.
    return {
      w: view.viewportSize.w || window.innerWidth,
      h: view.viewportSize.h || window.innerHeight,
    }
  }
  return screenSize.value
})

const contentObject = computed<CanvasObject>(() => {
  if (!maximized.value) return props.object
  const size = maximizedSize.value
  return { ...props.object, w: size.w, h: size.h - HEADER_H } as CanvasObject
})

function onFramePointerDown() {
  ws.bringToFront(props.object.id)
  ws.select(props.object.id)
}

function onClose() {
  ws.removeObject(props.object.id)
}
</script>

<template>
  <Teleport to="body" :disabled="!maximized || object.type === 'youtube'">
  <div
    ref="frameEl"
    class="frame"
    :class="[
      `frame--${object.type}`,
      {
        'is-live': live,
        'is-suspended': suspended && !maximized,
        'is-materializing': materializing && !maximized,
        'is-scan-up': scanUp,
        'is-maximized': maximized && object.type !== 'youtube',
        'is-maximized-in-world': maximized && object.type === 'youtube',      },
    ]"
    :style="style"
    :data-object-id="object.id"
    @pointerdown="onFramePointerDown"
    @animationend="onAnimationEnd"
  >
    <header class="frame__header" @pointerdown="startManipulation($event, 'drag')" @dblclick="toggleMaximize">
      <span class="frame__type">{{ def.label }}</span>
      <span class="frame__title" :title="title">{{ title }}</span>
      <slot name="header-extra" />
      <button
        v-if="maximized && (object.type === 'pdf' || object.type === 'youtube')"
        class="frame__notes"
        :class="{ on: notes.enabled }"
        :title="object.type === 'pdf' ? 'Notes Mode (N): click where a passage starts, Shift-click where it ends. Or select text and press S.' : 'Notes Mode (N)'"
        @pointerdown.stop
        @dblclick.stop
        @click="notes.setEnabled(!notes.enabled)"
      >
        Notes Mode
      </button>
      <button
        class="frame__btn"
        :title="maximized ? 'Exit full screen (Esc)' : 'Full screen'"
        @pointerdown.stop
        @dblclick.stop
        @click="toggleMaximize"
      >
        <svg v-if="maximized" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <rect x="1.5" y="3.5" width="7" height="7" rx="1" />
          <path d="M3.5 3.5V2.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1" />
        </svg>
        <svg v-else viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <rect x="1.5" y="1.5" width="9" height="9" rx="1" />
        </svg>
      </button>
      <button class="frame__btn frame__close" title="Remove from canvas" @pointerdown.stop @dblclick.stop @click="onClose">×</button>
    </header>
    <div class="frame__body">
      <component :is="def.component" :object="contentObject" :suspended="suspended && !maximized" :fullscreen="maximized" />
      <div v-if="suspended && !maximized" class="frame__placeholder">
        <span>{{ def.label }}</span>
        <strong>{{ title }}</strong>
      </div>
    </div>
    <div v-if="!maximized" class="frame__resize" title="Resize" @pointerdown="startManipulation($event, 'resize')" />
    <template v-if="materializing && !maximized">
      <div class="holo" aria-hidden="true" />
      <div class="holo__hud" aria-hidden="true">
        <i class="holo__corner holo__corner--tl" /><i class="holo__corner holo__corner--tr" />
        <i class="holo__corner holo__corner--bl" /><i class="holo__corner holo__corner--br" />
        <span class="holo__readout">RENDERING · {{ def.label }}</span>
        <span class="holo__pct" />
      </div>
    </template>
  </div>
  </Teleport>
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
  border-radius: var(--radius-large);
  box-shadow: var(--shadow-md);
  overflow: hidden;
  contain: layout paint;
}
/* The YouTube window grows/shrinks when its transcript opens; the height is a
   resolved numeric value, so it can be animated. Never during a live resize or
   the in-place maximize. */
.frame--youtube:not(.is-live):not(.is-maximized-in-world) {
  transition: height var(--duration-slow) var(--ease-out);
}
.frame.is-live {
  will-change: transform;
  box-shadow: var(--shadow-lg);
}
.frame__header {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  height: 34px;
  padding: 0 var(--space-2) 0 var(--space-3);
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
  font-size: var(--text-small);
  font-weight: 500;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.frame__btn {
  position: relative;
  flex: none;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-medium);
  background: transparent;
  color: var(--text-3);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}
/* Expand the hit target to 36px without changing the visual size. */
.frame__btn::after {
  content: '';
  position: absolute;
  inset: -4px;
}
.frame__btn svg {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.3;
}
.frame__btn:hover {
  background: var(--hover);
  color: var(--text);
}
/* Full screen: fixed over the whole app, outside the zoomed canvas. */
.frame.is-maximized {
  position: fixed;
  inset: 0;
  z-index: 35;
  border: 0;
  border-radius: 0;
  box-shadow: none;
}
/* YouTube maximizes in place so its iframe is never reparented (which would
   reload the player). The style computed cancels the camera transform. */
.frame.is-maximized-in-world {
  z-index: 1000;
  border: 0;
  border-radius: 0;
  box-shadow: none;
}
.frame.is-maximized .frame__header {
  cursor: default;
}
.frame__notes {
  flex: none;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: var(--text-caption);
  font-weight: 550;
  cursor: pointer;
}
.frame__notes.on {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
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
/* ---- Holographic scan-in ----
   The frame is revealed top-to-bottom behind a laser scan line (WebGL), under a
   blueprint wash that flickers and then dissolves into the real content.
   Only clip-path, opacity and transform animate, so heavy content (PDF pages)
   is never re-laid out or repainted. The laser scan line and outline trace are
   drawn by the shared WebGL layer (laser.ts). Elements are removed once the
   animation ends. */
.frame.is-materializing {
  animation: holo-reveal 1500ms cubic-bezier(0.25, 0.7, 0.2, 1) var(--scan-delay) both;
}
.frame.is-materializing.is-scan-up {
  animation-name: holo-reveal-up;
}
@keyframes holo-reveal {
  0% {
    clip-path: inset(-32px -32px 100% -32px);
  }
  6% { opacity: 0.4; }
  9% { opacity: 1; }
  12% { opacity: 0.6; }
  16% { opacity: 1; }
  44% {
    clip-path: inset(-32px -32px -32px -32px);
  }
  100% {
    clip-path: inset(-32px -32px -32px -32px);
  }
}
@keyframes holo-reveal-up {
  0% {
    clip-path: inset(100% -32px -32px -32px);
  }
  6% { opacity: 0.4; }
  9% { opacity: 1; }
  12% { opacity: 0.6; }
  16% { opacity: 1; }
  44% {
    clip-path: inset(-32px -32px -32px -32px);
  }
  100% {
    clip-path: inset(-32px -32px -32px -32px);
  }
}
/* Faint blueprint wash: tint, fine scanlines and a light grid. */
.holo {
  position: absolute;
  inset: 0;
  z-index: 2;
  pointer-events: none;
  background:
    repeating-linear-gradient(0deg, var(--holo-line) 0 1px, transparent 1px 3px),
    linear-gradient(var(--holo-grid) 1px, transparent 1px) 0 0 / 22px 22px,
    linear-gradient(90deg, var(--holo-grid) 1px, transparent 1px) 0 0 / 22px 22px,
    var(--holo-wash);
  box-shadow: inset 0 0 24px var(--holo-glow);
  animation: holo-fade 1500ms ease-out var(--scan-delay) both;
}
@keyframes holo-fade {
  0%,
  35% {
    opacity: 1;
  }
  100% {
    opacity: 0;
  }
}
/* HUD: targeting brackets snap onto the corners, plus a readout that counts to 100%. */
.holo__hud {
  position: absolute;
  inset: 0;
  z-index: 4;
  pointer-events: none;
  font: 600 10px/1 ui-monospace, 'Cascadia Mono', Consolas, monospace;
  letter-spacing: 0.18em;
  color: var(--holo-beam);
  text-shadow: 0 0 6px var(--holo);
  animation: holo-fade 1500ms ease-out var(--scan-delay) both;
}
.holo__corner {
  position: absolute;
  width: 18px;
  height: 18px;
  border: 2px solid var(--holo);
  filter: drop-shadow(0 0 4px var(--holo));
  animation: holo-lock 420ms cubic-bezier(0.2, 0.9, 0.2, 1.2) var(--scan-delay) both;
}
.holo__corner--tl { top: 4px; left: 4px; border-right: 0; border-bottom: 0; --from: -14px, -14px; }
.holo__corner--tr { top: 4px; right: 4px; border-left: 0; border-bottom: 0; --from: 14px, -14px; }
.holo__corner--bl { bottom: 4px; left: 4px; border-right: 0; border-top: 0; --from: -14px, 14px; }
.holo__corner--br { bottom: 4px; right: 4px; border-left: 0; border-top: 0; --from: 14px, 14px; }
@keyframes holo-lock {
  from {
    transform: translate(var(--from)) scale(1.6);
    opacity: 0;
  }
  to {
    transform: none;
    opacity: 1;
  }
}
.holo__readout {
  position: absolute;
  left: 30px;
  top: 44px;
  text-transform: uppercase;
}
@property --holo-pct {
  syntax: '<integer>';
  inherits: false;
  initial-value: 0;
}
.holo__pct {
  position: absolute;
  right: 30px;
  bottom: 14px;
  counter-reset: pct var(--holo-pct);
  animation: holo-count 660ms cubic-bezier(0.25, 0.7, 0.2, 1) var(--scan-delay) both;
}
.holo__pct::after {
  content: counter(pct) '%';
}
@keyframes holo-count {
  to {
    --holo-pct: 100;
  }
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
