/**
 * Deterministic extractive summary used when no AI provider is configured.
 * It selects real transcript sentences by word frequency and time coverage,
 * so it cannot invent facts, quotes or timestamps. The UI labels it as
 * extractive rather than AI-generated.
 */

import { SummaryError, type SummaryKeyPoint, type SummaryTopic, type VideoSummary } from './ai.js'
import { transcriptHash, type TranscriptSegment } from './youtube.js'

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'are', 'was', 'were', 'have', 'has',
  'had', 'not', 'but', 'they', 'them', 'their', 'there', 'here', 'what', 'when', 'where', 'which',
  'who', 'why', 'how', 'from', 'into', 'about', 'just', 'like', 'can', 'could', 'would', 'should',
  'will', 'shall', 'may', 'might', 'must', 'been', 'being', 'because', 'while', 'also', 'than',
  'then', 'once', 'only', 'very', 'more', 'most', 'some', 'such', 'other', 'over', 'under', 'again',
  'further', 'each', 'few', 'both', 'all', 'any', 'own', 'same', 'too', 'does', 'did', 'doing',
  'done', 'get', 'got', 'make', 'made', 'say', 'said', 'says', 'one', 'two', 'three', 'four',
  'five', 'six', 'seven', 'eight', 'nine', 'ten', 'yeah', 'okay', 'right', 'well', 'know', 'think',
  'going', 'gonna', 'want', 'need', 'really', 'actually', 'maybe', 'thing', 'things', 'stuff',
  'kind', 'sort', 'lot', 'much', 'many', 'people', 'time', 'times', 'way', 'ways', 'now', 'new',
  'old', 'good', 'bad', 'big', 'small', 'first', 'last', 'next', 'back', 'out', 'up', 'down', 'off',
  'on', 'in', 'at', 'to', 'of', 'is', 'it', 'its', 'as', 'by', 'or', 'if', 'so', 'we', 'he', 'she',
  'i', 'a', 'an', 'be', 'do', 'no', 'yes', 'me', 'my', 'our', 'us', 'his', 'her', 'him', 'these',
  'those', 'am',
])

function words(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z0-9'-]{2,}/g) ?? []).filter((w) => !STOPWORDS.has(w))
}

function truncate(text: string, max = 240): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const cut = clean.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${cut.slice(0, space > 40 ? space : max).trim()}…`
}

function frequencies(segments: TranscriptSegment[]): Map<string, number> {
  const freq = new Map<string, number>()
  for (const s of segments) {
    for (const w of words(s.text)) freq.set(w, (freq.get(w) ?? 0) + 1)
  }
  return freq
}

function scoreSegment(s: TranscriptSegment, freq: Map<string, number>): number {
  const ws = words(s.text)
  if (!ws.length) return 0
  let score = 0
  const seen = new Set<string>()
  for (const w of ws) {
    if (seen.has(w)) continue
    seen.add(w)
    score += freq.get(w) ?? 0
  }
  const lengthFactor = ws.length < 4 ? 0.6 : ws.length > 60 ? 0.8 : 1
  return (score / Math.sqrt(ws.length)) * lengthFactor
}

function topicTitle(segments: TranscriptSegment[], index: number): string {
  const lead = [...segments].sort((a, b) => a.start - b.start)[0]
  if (!lead) return `Part ${index + 1}`
  const clean = lead.text.replace(/\s+/g, ' ').trim()
  const parts = clean.split(' ')
  const short = parts.slice(0, 7).join(' ')
  return parts.length > 7 ? `${short}…` : short
}

function keyPoint(segment: TranscriptSegment, topicIndex: number, pointIndex: number): SummaryKeyPoint {
  return {
    id: `kp-${topicIndex}-${pointIndex}`,
    text: truncate(segment.text, 240),
    startTime: segment.start,
    ...(segment.duration > 0 ? { endTime: segment.start + segment.duration } : {}),
    segmentIds: [segment.id],
  }
}

export function extractiveSummary(input: {
  videoId: string
  title?: string
  segments: TranscriptSegment[]
  untimed?: boolean
}): VideoSummary {
  const segments = (Array.isArray(input.segments) ? input.segments : []).filter(
    (s) => s && typeof s.id === 'string' && typeof s.text === 'string' && s.text.trim(),
  )
  if (!segments.length) {
    throw new SummaryError('There is no transcript to summarize.', 400, 'no_transcript')
  }
  const timed = segments.some(
    (s) => Number.isFinite(s.start) && (s.start > 0 || (Number.isFinite(s.duration) && s.duration > 0)),
  )
  if (input.untimed || !timed) {
    throw new SummaryError(
      'This transcript has no timestamps, so key points cannot be placed on the video. Import a timed transcript or configure Gemini for video analysis.',
      422,
      'transcript_untimed',
    )
  }

  const ordered = [...segments].sort((a, b) => a.start - b.start)
  const duration = Math.max(...ordered.map((s) => s.start + (s.duration || 0)))
  const freq = frequencies(ordered)
  const topicCount = Math.min(5, Math.max(2, Math.round(duration / 180)))
  const windowSize = duration / topicCount
  const topics: SummaryTopic[] = []
  const selected: TranscriptSegment[] = []

  for (let i = 0; i < topicCount; i++) {
    const from = i * windowSize
    const to = i === topicCount - 1 ? duration + 1 : (i + 1) * windowSize
    const inWindow = ordered.filter((s) => s.start >= from && s.start < to)
    if (!inWindow.length) continue
    const picks = [...inWindow]
      .sort((a, b) => scoreSegment(b, freq) - scoreSegment(a, freq) || a.start - b.start)
      .slice(0, 3)
      .sort((a, b) => a.start - b.start)
    topics.push({
      id: `topic-${topics.length}`,
      title: topicTitle(picks, topics.length),
      keyPoints: picks.map((s, k) => keyPoint(s, topics.length, k)),
    })
    selected.push(...picks)
  }

  if (!topics.length) {
    const s = ordered[0]
    topics.push({
      id: 'topic-0',
      title: topicTitle([s], 0),
      keyPoints: [keyPoint(s, 0, 0)],
    })
    selected.push(s)
  }

  const overviewSegments = [...selected]
    .sort((a, b) => scoreSegment(b, freq) - scoreSegment(a, freq) || a.start - b.start)
    .slice(0, 3)
    .sort((a, b) => a.start - b.start)
  const overview = truncate(overviewSegments.map((s) => s.text).join(' '), 500)

  return {
    videoId: input.videoId,
    overview,
    topics,
    transcriptHash: transcriptHash(segments),
    analysisSource: 'extractive',
    provider: 'extractive',
    createdAt: Date.now(),
  }
}
