import { defineStore } from 'pinia'
import { ref, shallowRef } from 'vue'
import type { ID, Locator } from '../knowledge/models'
import type { CaptureAdapter } from './types'
import { captureSelection } from './captureEngine'

export interface Anchor {
  objectId: ID
  pos: unknown
}

/**
 * Notes Mode state machine:
 *   idle ──click──▶ anchored ──shift+click (same source)──▶ capturing ──▶ idle
 *   anchored ──click──▶ anchored (moved)        Esc / mode off ──▶ idle
 */
export const useNotesMode = defineStore('notesMode', () => {
  const enabled = ref(false)
  const anchor = shallowRef<Anchor | null>(null)
  const capturing = ref(false)
  /** Briefly emphasized selection right after a capture, for feedback. */
  const flash = shallowRef<{ objectId: ID; locator: Locator; until: number } | null>(null)
  /** Request for a source viewer to scroll to a capture's location. */
  const reveal = shallowRef<{ sourceId: ID; locator: Locator; nonce: number } | null>(null)

  function setEnabled(v: boolean) {
    enabled.value = v
    if (!v) anchor.value = null
  }

  function clearAnchor() {
    anchor.value = null
  }

  async function handlePoint(adapter: CaptureAdapter, clientX: number, clientY: number, shift: boolean) {
    if (!enabled.value || capturing.value) return
    const pos = adapter.hitTest(clientX, clientY)
    if (!pos) return
    const a = anchor.value
    if (!shift || !a || a.objectId !== adapter.objectId) {
      anchor.value = { objectId: adapter.objectId, pos }
      return
    }
    capturing.value = true
    try {
      const resolved = await adapter.resolve(a.pos, pos)
      if (!resolved) return
      anchor.value = null
      flash.value = { objectId: adapter.objectId, locator: resolved.locator, until: Date.now() + 1200 }
      const f = flash.value
      setTimeout(() => {
        if (flash.value === f) flash.value = null
      }, 1200)
      await captureSelection(adapter, resolved)
    } finally {
      capturing.value = false
    }
  }

  function revealCapture(sourceId: ID, locator: Locator) {
    reveal.value = { sourceId, locator, nonce: Date.now() }
  }

  return { enabled, anchor, capturing, flash, reveal, setEnabled, clearAnchor, handlePoint, revealCapture }
})
