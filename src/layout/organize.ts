import type { CanvasObject, Capture, ID } from '../knowledge/models'

const GAP = 48 // between clusters
const INNER_GAP = 24 // between a source and its notes
const NOTE_GAP = 16

interface Box {
  id: ID
  w: number
  h: number
}
interface Cluster {
  w: number
  h: number
  items: { id: ID; x: number; y: number }[]
}

/**
 * Deterministic layout: each source is grouped with the notes captured from
 * it (source left, notes in columns to its right), loose notes form a grid,
 * then clusters are shelf-packed into rows. Object sizes are never changed.
 * Pure function: same input, same output.
 */
export function organize(
  objects: CanvasObject[],
  captures: Map<ID, Capture>,
  aspect: number,
): Map<ID, { x: number; y: number }> {
  const out = new Map<ID, { x: number; y: number }>()
  if (!objects.length) return out

  const origin = {
    x: Math.min(...objects.map((o) => o.x)),
    y: Math.min(...objects.map((o) => o.y)),
  }
  const byReadingOrder = (a: CanvasObject, b: CanvasObject) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id)

  const sources = objects.filter((o) => o.type !== 'note').sort(byReadingOrder)
  const notes = objects.filter((o) => o.type === 'note').sort(byReadingOrder)
  const claimed = new Set<ID>()
  const clusters: Cluster[] = []

  for (const s of sources) {
    const sourceId = s.type === 'pdf' ? s.data.sourceId : undefined
    const own = notes
      .filter((n) => {
        if (claimed.has(n.id) || n.type !== 'note' || !n.data.captureId) return false
        return captures.get(n.data.captureId)?.sourceId === sourceId
      })
      .sort((a, b) => captureTime(a, captures) - captureTime(b, captures))
    own.forEach((n) => claimed.add(n.id))
    clusters.push(sourceCluster(s, own))
  }

  const loose = notes.filter((n) => !claimed.has(n.id))
  if (loose.length) clusters.push(gridCluster(loose))

  // Shelf packing: rows sized to the viewport's shape, biased wide because
  // side-by-side sources read better than stacked ones.
  const area = clusters.reduce((a, c) => a + (c.w + GAP) * (c.h + GAP), 0)
  const maxRow = Math.max(Math.max(...clusters.map((c) => c.w)), Math.sqrt(area * aspect) * 1.5)
  let x = 0
  let y = 0
  let rowH = 0
  for (const c of clusters) {
    if (x > 0 && x + c.w > maxRow) {
      x = 0
      y += rowH + GAP
      rowH = 0
    }
    for (const it of c.items) out.set(it.id, { x: origin.x + x + it.x, y: origin.y + y + it.y })
    x += c.w + GAP
    rowH = Math.max(rowH, c.h)
  }
  return out
}

function captureTime(n: CanvasObject, captures: Map<ID, Capture>) {
  return n.type === 'note' && n.data.captureId ? (captures.get(n.data.captureId)?.createdAt ?? 0) : 0
}

function sourceCluster(source: Box, notes: Box[]): Cluster {
  const items = [{ id: source.id, x: 0, y: 0 }]
  // Note columns are as tall as the source, so the cluster stays compact.
  const colMax = Math.max(source.h, 600)
  let cx = source.w + INNER_GAP
  let cy = 0
  let colW = 0
  let h = source.h
  for (const n of notes) {
    if (cy > 0 && cy + n.h > colMax) {
      cx += colW + NOTE_GAP
      cy = 0
      colW = 0
    }
    items.push({ id: n.id, x: cx, y: cy })
    cy += n.h + NOTE_GAP
    colW = Math.max(colW, n.w)
    h = Math.max(h, cy - NOTE_GAP)
  }
  return { w: notes.length ? cx + colW : source.w, h, items }
}

function gridCluster(notes: Box[]): Cluster {
  const cols = Math.ceil(Math.sqrt(notes.length))
  const colW = Math.max(...notes.map((n) => n.w))
  const items: Cluster['items'] = []
  const colY = new Array(cols).fill(0)
  notes.forEach((n, i) => {
    const c = i % cols
    items.push({ id: n.id, x: c * (colW + NOTE_GAP), y: colY[c] })
    colY[c] += n.h + NOTE_GAP
  })
  return { w: cols * colW + (cols - 1) * NOTE_GAP, h: Math.max(...colY) - NOTE_GAP, items }
}
