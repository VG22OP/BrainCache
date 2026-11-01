import type { CleanParagraph, TranscriptSegment } from '../../knowledge/models'

/** The clean paragraph containing the playhead, if any. */
export function paragraphAtTime(
  paragraphs: CleanParagraph[],
  time: number,
): CleanParagraph | null {
  return paragraphs.find((p) => time >= p.startTime && time <= p.endTime) ?? null
}

/** The raw segment index at the playhead, or -1 before the first segment. */
export function segmentIndexAtTime(segments: TranscriptSegment[], time: number): number {
  let index = -1
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].start <= time) index = i
  }
  return index
}

/**
 * The paragraph at the playhead, or the most recent one within `threshold`
 * seconds. Used by Store moment so a tap just after a sentence still saves it.
 */
export function momentParagraph(
  paragraphs: CleanParagraph[],
  time: number,
  threshold = 20,
): CleanParagraph | null {
  const inside = paragraphAtTime(paragraphs, time)
  if (inside) return inside
  let recent: CleanParagraph | null = null
  for (const p of paragraphs) {
    if (p.endTime <= time && time - p.endTime <= threshold) {
      if (!recent || p.endTime > recent.endTime) recent = p
    }
  }
  return recent
}
