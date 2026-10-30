import { newId, type Capture, type NoteObject } from '../knowledge/models'
import { getObjectType } from '../canvas/registry'
import { useWorkspace } from '../stores/workspace'
import { syncService } from '../sync/syncService'
import type { CaptureAdapter, ResolvedSelection } from './types'

const NOTE_GAP = 16
const COLUMN_GAP = 32

/**
 * Turns a resolved selection into knowledge: a Capture (source of truth),
 * a note on the canvas, and a queued sync. Nothing here waits on the network.
 */
export async function captureSelection(adapter: CaptureAdapter, sel: ResolvedSelection) {
  const ws = useWorkspace()
  const source = adapter.source()
  const host = ws.objects.get(adapter.objectId)
  if (!source || !host || !ws.canvas) return

  const capture: Capture = {
    id: newId(),
    type: 'capture',
    text: sel.text,
    sourceId: source.id,
    sourceType: source.type,
    sourceName: source.name,
    locator: sel.locator,
    canvasId: ws.canvas.id,
    canvasObjectId: '',
    createdAt: Date.now(),
  }

  const w = getObjectType('note').defaultSize.w
  const h = estimateNoteHeight(sel.text, w)
  const pos = placeBesideSource(host, w, h)
  const note: NoteObject = {
    id: newId(),
    canvasId: ws.canvas.id,
    type: 'note',
    x: pos.x,
    y: pos.y,
    w,
    h,
    z: 0,
    data: { captureId: capture.id },
  }
  capture.canvasObjectId = note.id

  try {
    await ws.addCaptureWithNote(capture, note)
  } catch (e) {
    ws.rollbackCapture(capture.id, note.id)
    ws.error = `Capture could not be saved: ${e instanceof Error ? e.message : String(e)}`
    return
  }
  // Fire and forget: the queue persists and retries on its own.
  syncService.enqueue(capture.id).catch((e) => console.error('enqueue failed', e))
}

function estimateNoteHeight(text: string, width: number) {
  // Header 34 + quote padding ~22 + footer ~44, 14px text at 1.45 line height.
  const charsPerLine = Math.max(20, Math.floor((width - 40) / 7.6))
  const lines = Math.ceil(text.length / charsPerLine)
  return Math.min(380, Math.max(120, 104 + lines * 21))
}

/**
 * Put the note in the first free slot alongside its source: right column,
 * then left column; if both are full, below the right column's contents.
 */
function placeBesideSource(host: { id: string; x: number; y: number; w: number; h: number }, w: number, h: number) {
  const ws = useWorkspace()
  const others = [...ws.objects.values()].filter((o) => o.id !== host.id)
  const firstFreeY = (x: number) => {
    let y = host.y
    for (let moved = true; moved; ) {
      moved = false
      for (const o of others) {
        if (o.x < x + w && o.x + o.w > x && o.y < y + h + NOTE_GAP && o.y + o.h + NOTE_GAP > y) {
          y = o.y + o.h + NOTE_GAP
          moved = true
        }
      }
    }
    return y
  }
  const right = host.x + host.w + COLUMN_GAP
  const left = host.x - COLUMN_GAP - w
  const yRight = firstFreeY(right)
  if (yRight + h <= host.y + host.h) return { x: right, y: yRight }
  const yLeft = firstFreeY(left)
  if (yLeft + h <= host.y + host.h) return { x: left, y: yLeft }
  return { x: right, y: yRight }
}
