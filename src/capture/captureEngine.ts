import { newId, type Capture } from '../knowledge/models'
import { useWorkspace } from '../stores/workspace'
import { syncService } from '../sync/syncService'
import type { CaptureAdapter, ResolvedSelection } from './types'

/**
 * Turns a resolved selection into knowledge: a Capture (source of truth,
 * shown as a highlight in its source) and a queued sync. No note card is
 * added to the canvas. Nothing here waits on the network.
 */
export async function captureSelection(adapter: CaptureAdapter, sel: ResolvedSelection) {
  const ws = useWorkspace()
  const source = adapter.source()
  if (!source || !ws.canvas) return

  const capture: Capture = {
    id: newId(),
    type: 'capture',
    text: sel.text,
    sourceId: source.id,
    sourceType: source.type,
    sourceName: source.name,
    locator: sel.locator,
    canvasId: ws.canvas.id,
    // The source's chosen Knowledge Page; unset = its own page, linked once synced.
    ...(source.knowledgePageId ? { knowledgePageId: source.knowledgePageId } : {}),
    createdAt: Date.now(),
  }

  try {
    await ws.addCapture(capture)
  } catch (e) {
    ws.rollbackCapture(capture.id)
    ws.error = `Capture could not be saved: ${e instanceof Error ? e.message : String(e)}`
    return
  }
  // Fire and forget: the queue persists and retries on its own.
  syncService.enqueue(capture.id).catch((e) => console.error('enqueue failed', e))
}
