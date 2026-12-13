import type { NormRect } from '../../knowledge/models'
import type { PageTextItem } from './pdfjs'

/** A caret position inside the PDF's text: between two characters of one text item. */
export interface PdfPosition {
  page: number // 1-based
  item: number // index into the page's text items (== TextLayer.textDivs index)
  offset: number // character offset within item.str, 0..str.length
}

export function comparePositions(a: PdfPosition, b: PdfPosition) {
  return a.page - b.page || a.item - b.item || a.offset - b.offset
}

/**
 * Map a click to a caret position using the rendered text-layer spans.
 * Picks the span under the point, else the nearest span on the same line,
 * else the nearest span on the page. Then finds the closest character
 * boundary by measuring the span's glyph boxes.
 */
export function hitTestPage(
  page: number,
  textDivs: HTMLElement[],
  clientX: number,
  clientY: number,
): PdfPosition | null {
  let best: { i: number; score: number } | null = null
  for (let i = 0; i < textDivs.length; i++) {
    const div = textDivs[i]
    if (!div.isConnected || !div.textContent) continue
    const r = div.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) continue
    const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0
    const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0
    // Same-line distance matters far less than jumping to another line.
    const score = dy === 0 ? dx : 10000 + dy * 10 + dx
    if (!best || score < best.score) best = { i, score }
    if (score === 0) break
  }
  if (!best || best.score > 10000 + 60 * 10) return null
  const div = textDivs[best.i]
  return { page, item: best.i, offset: closestOffset(div, clientX) }
}

function closestOffset(div: HTMLElement, clientX: number): number {
  const node = div.firstChild
  if (!node || node.nodeType !== Node.TEXT_NODE) return 0
  const len = node.textContent!.length
  const range = document.createRange()
  for (let k = 0; k < len; k++) {
    range.setStart(node, k)
    range.setEnd(node, k + 1)
    const r = range.getBoundingClientRect()
    if (clientX < r.left + r.width / 2) return k
  }
  return len
}

/** Exact selected text, built from PDF.js text content rather than DOM text. */
export function extractText(
  start: PdfPosition,
  end: PdfPosition,
  pages: Map<number, PageTextItem[]>,
): string {
  let out = ''
  for (let p = start.page; p <= end.page; p++) {
    const items = pages.get(p) ?? []
    const from = p === start.page ? start.item : 0
    const to = p === end.page ? end.item : items.length - 1
    for (let i = from; i <= to && i < items.length; i++) {
      const s = items[i].str
      const a = p === start.page && i === start.item ? start.offset : 0
      const b = p === end.page && i === end.item ? end.offset : s.length
      out += s.slice(a, b)
      const isLast = p === end.page && i === to
      if (!isLast && items[i].hasEOL) out = joinLine(out)
    }
    if (p < end.page) out = joinLine(out)
  }
  return out.replace(/\s+/g, ' ').trim()
}

/**
 * Case-insensitive plain-text search over one page's items. The page text is
 * rebuilt with the same line-join rule as `extractText` (an item with hasEOL
 * joins with a space, unless the line already ends in whitespace or a
 * hyphen), so a phrase finds what a capture of that phrase would store.
 * Returns caret positions; the caller turns them into rects.
 */
export function findInPage(page: number, items: PageTextItem[], rawQuery: string): { start: PdfPosition; end: PdfPosition }[] {
  const q = rawQuery.trim().replace(/\u00a0/g, ' ').toLowerCase()
  if (!q) return []
  let hay = ''
  const itemAt: number[] = []
  const offAt: number[] = []
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    // joinLine over the seam between i-1 and i, matching extractText.
    if (hay && items[i - 1].hasEOL && !/\S-$/.test(hay) && !/\s$/.test(hay)) {
      hay += ' '
      itemAt.push(-1) // synthetic space: never a match boundary (query is trimmed)
      offAt.push(0)
    }
    for (let k = 0; k < it.str.length; k++) {
      itemAt.push(i)
      offAt.push(k)
    }
    hay += it.str
  }
  const hayL = hay.replace(/\u00a0/g, ' ').toLowerCase()
  const out: { start: PdfPosition; end: PdfPosition }[] = []
  let i = hayL.indexOf(q)
  while (i !== -1) {
    const e = i + q.length
    const si = itemAt[i]
    const ei = itemAt[e - 1]
    if (si >= 0 && ei >= 0) {
      out.push({
        start: { page, item: si, offset: offAt[i] },
        end: { page, item: ei, offset: offAt[e - 1] + 1 },
      })
    }
    i = hayL.indexOf(q, e)
  }
  return out
}

function joinLine(text: string) {
  // A trailing hyphen stays as written; we don't guess whether it was a
  // line-break hyphen or a real one. Otherwise lines join with a space.
  if (/\S-$/.test(text)) return text
  return /\s$/.test(text) ? text : text + ' '
}

/**
 * Highlight rects for a selection, normalized to each page. Uses the DOM when
 * the page's text layer is rendered (precise); otherwise falls back to the
 * item geometry from the PDF (proportional within an item).
 */
export function selectionRects(
  start: PdfPosition,
  end: PdfPosition,
  pages: Map<number, PageTextItem[]>,
  dom: (page: number) => { pageEl: HTMLElement; textDivs: HTMLElement[] } | null,
  pdfSize: (page: number) => { width: number; height: number },
): { page: number; rect: NormRect }[] {
  const rects: { page: number; rect: NormRect }[] = []
  for (let p = start.page; p <= end.page; p++) {
    const items = pages.get(p) ?? []
    const from = p === start.page ? start.item : 0
    const to = p === end.page ? end.item : items.length - 1
    const d = dom(p)
    const pageBox = d?.pageEl.getBoundingClientRect()
    const size = pdfSize(p)
    for (let i = from; i <= to && i < items.length; i++) {
      const it = items[i]
      if (!it.str.trim()) continue
      const a = p === start.page && i === start.item ? start.offset : 0
      const b = p === end.page && i === end.item ? end.offset : it.str.length
      if (b <= a) continue
      const div = d?.textDivs[i]
      if (d && pageBox && div?.firstChild?.nodeType === Node.TEXT_NODE) {
        const range = document.createRange()
        range.setStart(div.firstChild, a)
        range.setEnd(div.firstChild, b)
        for (const r of range.getClientRects()) {
          rects.push({
            page: p,
            rect: {
              x: (r.left - pageBox.left) / pageBox.width,
              y: (r.top - pageBox.top) / pageBox.height,
              w: r.width / pageBox.width,
              h: r.height / pageBox.height,
            },
          })
        }
      } else {
        // PDF space: origin bottom-left, transform[4..5] is the baseline start.
        const [, , , , e, f] = it.transform
        const fa = a / it.str.length
        const fb = b / it.str.length
        rects.push({
          page: p,
          rect: {
            x: (e + it.width * fa) / size.width,
            y: (size.height - f - it.height) / size.height,
            w: (it.width * (fb - fa)) / size.width,
            h: it.height / size.height,
          },
        })
      }
    }
  }
  return mergeLineRects(rects)
}

/** Merge touching rects on the same line so highlights read as one bar. */
function mergeLineRects(rects: { page: number; rect: NormRect }[]) {
  const out: { page: number; rect: NormRect }[] = []
  for (const r of rects) {
    const prev = out[out.length - 1]
    if (
      prev &&
      prev.page === r.page &&
      Math.abs(prev.rect.y - r.rect.y) < r.rect.h * 0.5 &&
      r.rect.x - (prev.rect.x + prev.rect.w) < 0.02 &&
      r.rect.x >= prev.rect.x
    ) {
      const right = Math.max(prev.rect.x + prev.rect.w, r.rect.x + r.rect.w)
      const top = Math.min(prev.rect.y, r.rect.y)
      const bottom = Math.max(prev.rect.y + prev.rect.h, r.rect.y + r.rect.h)
      prev.rect = { x: prev.rect.x, y: top, w: right - prev.rect.x, h: bottom - top }
    } else {
      out.push({ page: r.page, rect: { ...r.rect } })
    }
  }
  return out
}
