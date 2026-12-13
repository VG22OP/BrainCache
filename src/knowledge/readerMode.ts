import { ref } from 'vue'

/**
 * How the open page is shown: 'full' covers the canvas (single click, #/page/
 * route); 'side' is a resizable panel beside the canvas (double-click), so the
 * canvas stays usable. While the side panel is open, single clicks in the
 * sidebar load into it.
 */
export const readerMode = ref<'full' | 'side'>('full')

const WIDTH_KEY = 'bc.sideReaderWidth'
export const SIDE_MIN = 320

function readWidth() {
  try {
    const n = Number(localStorage.getItem(WIDTH_KEY))
    return Number.isFinite(n) && n >= SIDE_MIN ? n : 480
  } catch {
    return 480
  }
}
export const sideWidth = ref(readWidth())

export function saveSideWidth() {
  try {
    localStorage.setItem(WIDTH_KEY, String(Math.round(sideWidth.value)))
  } catch {}
}
