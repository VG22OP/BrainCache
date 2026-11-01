import { defineStore } from 'pinia'
import { reactive, ref, watch } from 'vue'
import type { Camera, ID } from '../knowledge/models'

export const MIN_ZOOM = 0.1
export const MAX_ZOOM = 4

export type InteractionKind = 'idle' | 'drag' | 'resize' | 'pan'

function readFlag(key: string, fallback: boolean) {
  try {
    const v = localStorage.getItem(key)
    return v === null ? fallback : v === '1'
  } catch {
    return fallback
  }
}

/** View state of the canvas: camera, current manipulation, and perf settings. */
export const useCanvasView = defineStore('canvasView', () => {
  const camera = reactive<Camera>({ x: 0, y: 0, zoom: 1 })
  /** Zoom after the user stops zooming; expensive content re-renders against this. */
  const settledZoom = ref(1)
  const interaction = ref<{ kind: InteractionKind; objectId?: ID }>({ kind: 'idle' })
  const perfModeEnabled = ref(readFlag('bc.perfMode', true))
  const animatingLayout = ref(false)
  /** Bumped to replay the holographic scan-in on every frame (e.g. after Organize). */
  const holoScan = ref(0)
  /** Size of the canvas viewport, kept current by CanvasView's ResizeObserver. */
  const viewportSize = ref({ w: 0, h: 0 })
  /** YouTube window currently maximized in place (not teleported). */
  const maximizedObjectId = ref<ID | null>(null)
  let viewportEl: HTMLElement | null = null
  /** Last pointer position in client coordinates; not reactive on purpose. */
  let lastPointer: { x: number; y: number } | null = null

  watch(perfModeEnabled, (v) => {
    try {
      localStorage.setItem('bc.perfMode', v ? '1' : '0')
    } catch {}
  })

  let zoomTimer: number | undefined
  watch(
    () => camera.zoom,
    (z) => {
      clearTimeout(zoomTimer)
      zoomTimer = window.setTimeout(() => (settledZoom.value = z), 180)
    },
  )

  function setViewport(el: HTMLElement | null) {
    viewportEl = el
  }

  function setViewportSize(w: number, h: number) {
    viewportSize.value = { w, h }
  }

  function setMaximized(id: ID | null) {
    maximizedObjectId.value = id
  }

  function setPointer(clientX: number, clientY: number) {
    lastPointer = { x: clientX, y: clientY }
  }

  function getPointer() {
    return lastPointer
  }

  function viewportRect() {
    return viewportEl?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight)
  }

  function setCamera(c: Camera) {
    camera.x = c.x
    camera.y = c.y
    camera.zoom = c.zoom
    settledZoom.value = c.zoom
  }

  function screenToWorld(clientX: number, clientY: number) {
    const r = viewportRect()
    return {
      x: (clientX - r.left - camera.x) / camera.zoom,
      y: (clientY - r.top - camera.y) / camera.zoom,
    }
  }

  function viewportCenterWorld() {
    const r = viewportRect()
    return screenToWorld(r.left + r.width / 2, r.top + r.height / 2)
  }

  function zoomAt(clientX: number, clientY: number, nextZoom: number) {
    const r = viewportRect()
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, nextZoom))
    const sx = clientX - r.left
    const sy = clientY - r.top
    // Keep the world point under the cursor fixed.
    camera.x = sx - ((sx - camera.x) / camera.zoom) * z
    camera.y = sy - ((sy - camera.y) / camera.zoom) * z
    camera.zoom = z
  }

  function panBy(dx: number, dy: number) {
    camera.x += dx
    camera.y += dy
  }

  /** Fit a world rect into the viewport, leaving room for the floating toolbar. */
  function fitBounds(b: { x: number; y: number; w: number; h: number }, padding = 40, topInset = 64) {
    const r = viewportRect()
    if (b.w <= 0 || b.h <= 0) return
    const availW = r.width - padding * 2
    const availH = r.height - padding * 2 - topInset
    const z = Math.min(1, Math.max(MIN_ZOOM, Math.min(availW / b.w, availH / b.h)))
    camera.zoom = z
    camera.x = (r.width - b.w * z) / 2 - b.x * z
    camera.y = topInset + padding + (availH - b.h * z) / 2 - b.y * z
  }

  function beginInteraction(kind: InteractionKind, objectId?: ID) {
    interaction.value = { kind, objectId }
  }

  function endInteraction() {
    interaction.value = { kind: 'idle' }
  }

  return {
    camera,
    settledZoom,
    interaction,
    perfModeEnabled,
    animatingLayout,
    holoScan,
    viewportSize,
    maximizedObjectId,
    setViewport,
    setViewportSize,
    setMaximized,
    setPointer,
    getPointer,
    viewportRect,
    setCamera,
    screenToWorld,
    viewportCenterWorld,
    zoomAt,
    panBy,
    fitBounds,
    beginInteraction,
    endInteraction,
  }
})
