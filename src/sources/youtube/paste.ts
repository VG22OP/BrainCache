import type { CanvasObject, ID, Source } from '../../knowledge/models'
import { parseYouTubeUrl } from './url'

/** True when the paste belongs to a field, not to the canvas. */
export function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || typeof el.closest !== 'function') return false
  return !!el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [data-no-canvas-paste]')
}

/** Pull the first YouTube URL out of pasted text, ignoring surrounding prose. */
export function youtubeUrlFromText(text: string): { url: string; videoId: string } | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const direct = parseYouTubeUrl(trimmed)
  if (direct) return { url: trimmed, videoId: direct }
  const tokens = trimmed.split(/\s+/)
  for (const token of tokens) {
    const cleaned = token.replace(/^[("'<]+|[)"'>.,;!?]+$/g, '')
    const id = parseYouTubeUrl(cleaned)
    if (id) return { url: cleaned, videoId: id }
  }
  return null
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

/**
 * Centre a new window on the cursor. If that would cover an existing window,
 * nudge it by a small diagonal offset (never far from where the user pasted).
 */
export function placeAt(world: { x: number; y: number }, size: { w: number; h: number }, existing: Rect[]): { x: number; y: number } {
  const base = { x: world.x - size.w / 2, y: world.y - size.h / 2 }
  for (const step of [0, 32, 64, 96]) {
    const candidate = { x: base.x + step, y: base.y + step, w: size.w, h: size.h }
    if (!existing.some((r) => rectsOverlap(candidate, r))) return { x: candidate.x, y: candidate.y }
  }
  return { x: base.x + 32, y: base.y + 32 }
}

/** The canvas window already showing this video, if any. */
export function findYouTubeObject(
  objects: Iterable<CanvasObject>,
  sources: Map<ID, Source>,
  videoId: string,
): CanvasObject | undefined {
  for (const o of objects) {
    if (o.type !== 'youtube') continue
    const s = sources.get(o.data.sourceId)
    if (s?.type === 'youtube' && s.videoId === videoId) return o
  }
  return undefined
}
