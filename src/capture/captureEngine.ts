import { newId, type Capture } from '../knowledge/models'
import { useWorkspace } from '../stores/workspace'
import { syncService } from '../sync/syncService'
import type { CaptureAdapter, ResolvedSelection } from './types'

/**
 * Turns a resolved selection into knowledge: a Capture (source of truth,
 * shown as a highlight in its source) and a queued sync. Adapters that ask
 * for it also get a note card on the canvas next to their window. Nothing
 * here waits on the network.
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

  if (adapter.noteCard) {
    // Place the card beside the source window, stepping down for each
    // existing card so repeated captures do not stack exactly.
    const anchor = ws.objects.get(adapter.objectId)
    const siblings = [...ws.captures.values()].filter(
      (c) => c.sourceId === source.id && c.canvasObjectId && c.id !== capture.id,
    ).length
    const at = anchor
      ? { x: anchor.x + anchor.w + 24, y: anchor.y + siblings * 28 }
      : { x: 80, y: 80 }
    const note = ws.addNote(at)
    ws.setNoteCapture(note.id, capture.id)
    ws.setCaptureCanvasObject(capture.id, note.id)
  }

  // Fire and forget: the queue persists and retries on its own.
  syncService.enqueue(capture.id).catch((e) => console.error('enqueue failed', e))
}
