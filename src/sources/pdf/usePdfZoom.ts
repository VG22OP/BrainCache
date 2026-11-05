import { computed, onBeforeUnmount, ref, watch } from 'vue'

/** Absolute PDF scale limits: 25%–800% of the PDF's natural size. */
export const MIN_PDF_ZOOM = 0.25
export const MAX_PDF_ZOOM = 8

/** Zoom levels the +/- controls step through. */
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6, 8]

/** A +/- click always changes the zoom by at least this factor. */
const MIN_STEP_RATIO = 1.04

/** How long the live zoom must be still before the canvas bitmap is rerendered. */
const SETTLE_MS = 160

interface PdfZoomOptions {
  /** Width available to a page, in CSS px (viewer width minus padding/scrollbar). */
  availableWidth: () => number
  /** PDF-space width of a page. */
  pageWidth: (page: number) => number
}

/**
 * Zoom state for one PDF viewer.
 *
 * `effectiveZoom` is the scale the page layout and text layer use right now.
 * `settledZoom` trails it by a short debounce and is what the canvas bitmap is
 * rendered at, so rapid +/- clicks only pay for one sharp render at the end.
 * Fit Width is derived from the live viewer width, never a fixed percentage.
 */
export function usePdfZoom(opts: PdfZoomOptions) {
  /** Manual absolute scale, used when fit mode is off. */
  const zoom = ref(1)
  const fitMode = ref(true)
  /** Page whose width Fit Width is calculated from. */
  const fitPage = ref(1)
  const settledZoom = ref(1)

  function clamp(z: number) {
    if (Number.isNaN(z)) return 1
    return Math.min(MAX_PDF_ZOOM, Math.max(MIN_PDF_ZOOM, z))
  }

  const effectiveZoom = computed(() => {
    if (!fitMode.value) return clamp(zoom.value)
    const width = opts.pageWidth(fitPage.value)
    return width > 0 ? clamp(opts.availableWidth() / width) : 1
  })

  const percent = computed(() => Math.round(effectiveZoom.value * 100))
  const canZoomIn = computed(() => effectiveZoom.value < MAX_PDF_ZOOM - 0.001)
  const canZoomOut = computed(() => effectiveZoom.value > MIN_PDF_ZOOM + 0.001)

  let settleTimer: number | undefined

  function settleNow() {
    clearTimeout(settleTimer)
    settledZoom.value = effectiveZoom.value
  }

  function scheduleSettle() {
    clearTimeout(settleTimer)
    settleTimer = window.setTimeout(() => {
      settledZoom.value = effectiveZoom.value
    }, SETTLE_MS)
  }

  function setZoom(next: number) {
    const z = clamp(next)
    const changed = Math.abs(z - effectiveZoom.value) > 0.001
    if (!changed && !fitMode.value) return
    fitMode.value = false
    zoom.value = z
    if (changed) scheduleSettle()
    else settleNow()
  }

  // Skip a step that's barely different: from a 203% fit width, "out" must go
  // to 175%, not 200%, or the click looks like it did nothing.
  function zoomIn() {
    const z = effectiveZoom.value
    setZoom(ZOOM_STEPS.find((s) => s > z * MIN_STEP_RATIO) ?? MAX_PDF_ZOOM)
  }

  function zoomOut() {
    const z = effectiveZoom.value
    setZoom([...ZOOM_STEPS].reverse().find((s) => s < z / MIN_STEP_RATIO) ?? MIN_PDF_ZOOM)
  }

  function reset() {
    setZoom(1)
  }

  function fitWidth(page: number) {
    fitPage.value = page
    fitMode.value = true
    settleNow()
  }

  /** Entering full screen: keep fit width live, or restore the manual zoom. */
  function onFullscreenEnter(page: number) {
    if (fitMode.value) {
      fitPage.value = page
      settleNow()
    } else {
      settledZoom.value = zoom.value
    }
  }

  // Fit width follows resizes and newly measured page sizes immediately.
  watch(
    () => [fitMode.value, effectiveZoom.value] as const,
    () => {
      if (fitMode.value) settleNow()
    },
  )

  onBeforeUnmount(() => clearTimeout(settleTimer))

  return {
    zoom,
    fitMode,
    fitPage,
    settledZoom,
    effectiveZoom,
    percent,
    canZoomIn,
    canZoomOut,
    setZoom,
    zoomIn,
    zoomOut,
    reset,
    fitWidth,
    onFullscreenEnter,
    settleNow,
  }
}
