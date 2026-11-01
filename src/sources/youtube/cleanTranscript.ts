import type { CleanParagraph, TranscriptSegment } from '../../knowledge/models'

/**
 * Conservative transcript cleanup. It removes obvious speech artifacts and
 * groups fragments into readable paragraphs, but never rewrites meaning and
 * never loses the link back to the original segments.
 */

const NON_SPEECH =
  /\[(?:laughter|music|applause|silence|inaudible|noise|cheering|sighs?|laughs?|crosstalk|foreign)\]/gi
const SIMPLE_FILLERS = /\b(?:um+|uh+|erm+|hmm+|mm+|mhm+)\b/gi
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'to', 'of', 'in', 'is', 'it', 'that', 'this', 'we', 'you', 'i', 'so', 'but', 'for', 'on', 'with',
])

/** Remove fillers, non-speech markers and obvious transcription repeats. */
export function cleanSegmentText(text: string): string {
  let s = text.replace(NON_SPEECH, ' ')
  s = s.replace(SIMPLE_FILLERS, ' ')
  // "you know" / "I mean" are fillers only at a clause boundary.
  s = s.replace(/(^|[,.]\s*)you know(?=\s*[,.]|\s*$)/gi, '$1')
  s = s.replace(/\byou know(?=\s*[,.]|\s*$)/gi, '')
  s = s.replace(/\bI mean(?=\s*,)/gi, '')
  // Collapse 3+ repeats of any word, and 2x repeats of a stopword ("the the").
  s = s.replace(/\b(\w+)(?:\s+\1\b){2,}/gi, '$1')
  s = s.replace(/\b(\w+)\s+\1\b/gi, (m, word: string) => (STOPWORDS.has(word.toLowerCase()) ? word : m))
  s = s.replace(/\s+([,.;:!?])/g, '$1')
  s = s.replace(/,\s*,/g, ',')
  s = s.replace(/,\s*([.!?])/g, '$1')
  s = s.replace(/([,.;:!?])(?=[^\s])/g, '$1 ')
  s = s.replace(/\s+/g, ' ').trim()
  s = s.replace(/^[,.;:!?]+/, '').trim()
  return s
}

function capitalize(s: string): string {
  const i = s.search(/[a-z]/i)
  if (i < 0) return s
  return s.slice(0, i) + s[i].toUpperCase() + s.slice(i + 1)
}

function endsSentence(s: string): boolean {
  return /[.?!…]["')\]]?$/.test(s.trim())
}

function withTerminal(text: string): string {
  return endsSentence(text) ? text : `${text}.`
}

interface Piece {
  segment: TranscriptSegment
  text: string
}

/**
 * Build readable paragraphs from raw segments. Paragraph text is the exact
 * concatenation of the cleaned segment texts, so `ranges` map every character
 * back to the segment it came from.
 */
export function cleanTranscript(segments: TranscriptSegment[]): CleanParagraph[] {
  const paragraphs: CleanParagraph[] = []
  let current: Piece[] = []
  let sentences = 0
  let length = 0
  let speaker: string | undefined
  let sentenceStart = true

  const flush = () => {
    if (!current.length) return
    const parts: string[] = []
    const ranges: CleanParagraph['ranges'] = []
    let cursor = 0
    for (const p of current) {
      if (!p.text) continue
      if (parts.length) cursor += 1
      const start = cursor
      parts.push(p.text)
      cursor += p.text.length
      ranges.push({ segmentId: p.segment.id, start, end: cursor })
    }
    const text = parts.join(' ')
    if (!text) {
      current = []
      sentences = 0
      length = 0
      return
    }
    const first = current[0].segment
    const last = current[current.length - 1].segment
    const end = last.start + (last.duration || 0)
    paragraphs.push({
      id: `p-${paragraphs.length}`,
      text: withTerminal(text),
      startTime: first.start,
      endTime: Math.max(end, first.start),
      segmentIds: current.map((p) => p.segment.id),
      ranges,
      ...(speaker ? { speaker } : {}),
    })
    current = []
    sentences = 0
    length = 0
  }

  for (const segment of segments) {
    if (segment.speaker !== speaker && current.length) flush()
    speaker = segment.speaker
    let text = cleanSegmentText(segment.text)
    if (text && sentenceStart) text = capitalize(text)
    sentenceStart = !text || endsSentence(text)
    current.push({ segment, text })
    length += text.length + 1
    if (endsSentence(text)) sentences++
    if (sentences >= 3 || length >= 450) flush()
  }
  flush()
  return paragraphs
}

export interface CleanPosition {
  paragraph: number
  offset: number
}

/** The source segment under a character offset in a clean paragraph. */
export function segmentAtOffset(
  paragraph: CleanParagraph,
  offset: number,
): { segmentId: string; offset: number } | null {
  if (!paragraph.ranges.length) return null
  for (const r of paragraph.ranges) {
    if (offset >= r.start && offset <= r.end) return { segmentId: r.segmentId, offset: Math.max(0, offset - r.start) }
  }
  const first = paragraph.ranges[0]
  const last = paragraph.ranges[paragraph.ranges.length - 1]
  if (offset < first.start) return { segmentId: first.segmentId, offset: 0 }
  return { segmentId: last.segmentId, offset: last.end - last.start }
}

/** Segment ids covered by a selection between two offsets in one paragraph. */
export function segmentIdsBetween(paragraph: CleanParagraph, from: number, to: number): string[] {
  const a = Math.min(from, to)
  const b = Math.max(from, to)
  return paragraph.ranges.filter((r) => r.end >= a && r.start <= b).map((r) => r.segmentId)
}
