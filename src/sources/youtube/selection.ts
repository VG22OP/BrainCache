import type { CleanParagraph, TranscriptSegment } from '../../knowledge/models'
import { segmentAtOffset, segmentIdsBetween } from './cleanTranscript'

export interface CleanPosition {
  kind: 'clean'
  paragraph: number
  offset: number
}

export interface RawPosition {
  kind: 'raw'
  segment: number
  offset: number
}

export type YtPosition = CleanPosition | RawPosition

/** A DOM selection position, before it is resolved against the transcript. */
export interface DomPosition {
  kind: 'clean' | 'raw'
  index: number
  offset: number
}

export interface ResolvedYtSelection {
  text: string
  originalText: string
  segmentIds: string[]
  startTime: number
  endTime: number
}

function endOf(s: TranscriptSegment): number {
  return s.start + (s.duration || 0)
}

function fromIds(segments: TranscriptSegment[], ids: string[], text: string): ResolvedYtSelection | null {
  const cited = segments.filter((s) => ids.includes(s.id))
  if (!text.trim() || !cited.length) return null
  return {
    text: text.trim(),
    originalText: cited.map((s) => s.text).join(' ').trim(),
    segmentIds: ids,
    startTime: cited[0].start,
    endTime: endOf(cited[cited.length - 1]),
  }
}

/** Selection inside the cleaned transcript. */
export function resolveCleanSelection(
  paragraphs: CleanParagraph[],
  segments: TranscriptSegment[],
  a: CleanPosition,
  b: CleanPosition,
): ResolvedYtSelection | null {
  const [start, end] = a.paragraph <= b.paragraph ? [a, b] : [b, a]
  const slice = paragraphs.slice(start.paragraph, end.paragraph + 1)
  if (!slice.length) return null
  if (start.paragraph === end.paragraph) {
    const p = paragraphs[start.paragraph]
    const from = Math.min(start.offset, end.offset)
    const to = Math.max(start.offset, end.offset)
    if (from === to) return null
    return fromIds(segments, segmentIdsBetween(p, from, to), p.text.slice(from, to))
  }
  const ids = slice.flatMap((p) => p.segmentIds)
  const text = slice.map((p) => p.text).join(' ')
  return fromIds(segments, ids, text)
}

/** Selection inside the raw transcript. */
export function resolveRawSelection(
  segments: TranscriptSegment[],
  a: RawPosition,
  b: RawPosition,
): ResolvedYtSelection | null {
  const [start, end] =
    a.segment < b.segment || (a.segment === b.segment && a.offset <= b.offset) ? [a, b] : [b, a]
  if (start.segment === end.segment && start.offset === end.offset) return null
  let text = ''
  const ids: string[] = []
  for (let i = start.segment; i <= end.segment; i++) {
    const s = segments[i]
    if (!s) continue
    ids.push(s.id)
    const from = i === start.segment ? start.offset : 0
    const to = i === end.segment ? end.offset : s.text.length
    text += s.text.slice(from, to) + (i < end.segment ? ' ' : '')
  }
  return fromIds(segments, ids, text.replace(/\s+/g, ' '))
}

function positionSegmentIndex(
  paragraphs: CleanParagraph[],
  segments: TranscriptSegment[],
  p: YtPosition,
): number | null {
  if (p.kind === 'raw') return p.segment
  const para = paragraphs[p.paragraph]
  if (!para) return null
  const hit = segmentAtOffset(para, p.offset)
  return hit ? segments.findIndex((s) => s.id === hit.segmentId) : null
}

/** Selection spanning both views (the user switched modes between clicks). */
export function resolveMixedSelection(
  paragraphs: CleanParagraph[],
  segments: TranscriptSegment[],
  a: YtPosition,
  b: YtPosition,
): ResolvedYtSelection | null {
  const ia = positionSegmentIndex(paragraphs, segments, a)
  const ib = positionSegmentIndex(paragraphs, segments, b)
  if (ia == null || ib == null) return null
  const from = Math.min(ia, ib)
  const to = Math.max(ia, ib)
  const ids = segments.slice(from, to + 1).map((s) => s.id)
  const text = segments.slice(from, to + 1).map((s) => s.text).join(' ')
  return fromIds(segments, ids, text)
}

export function resolveSelection(
  paragraphs: CleanParagraph[],
  segments: TranscriptSegment[],
  a: YtPosition,
  b: YtPosition,
): ResolvedYtSelection | null {
  if (a.kind === 'clean' && b.kind === 'clean') return resolveCleanSelection(paragraphs, segments, a, b)
  if (a.kind === 'raw' && b.kind === 'raw') return resolveRawSelection(segments, a, b)
  return resolveMixedSelection(paragraphs, segments, a, b)
}
