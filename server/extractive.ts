/**
 * Deterministic extractive summary used when no AI provider is configured.
 * It selects real transcript sentences by word frequency and time coverage,
 * so it cannot invent facts, quotes or timestamps. The UI labels it as
 * extractive rather than AI-generated.
 *
 * When the browser supplies cleaned paragraphs, those are the units, which
 * avoids the mid-sentence fragments of raw caption segments.
 */

import { SummaryError, type SummaryKeyPoint, type SummaryTopic, type VideoSummary } from './ai.js'
import { transcriptHash, type TranscriptSegment } from './youtube.js'

export interface ExtractiveParagraph {
  text: string
  startTime: number
  endTime: number
  segmentIds: string[]
}

interface SummaryUnit {
  text: string
  start: number
  duration: number
  segmentIds: string[]
}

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

/** The first complete sentence, so a key point never starts mid-thought. */
function firstSentence(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  const m = /^(.+?[.!?…])(?:\s|$)/.exec(clean)
  return m ? m[1] : clean
}

function truncate(text: string, max = 240): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const cut = clean.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${cut.slice(0, space > 40 ? space : max).trim()}…`
}

function frequencies(units: SummaryUnit[]): Map<string, number> {
  const freq = new Map<string, number>()
  for (const u of units) {
    for (const w of words(u.text)) freq.set(w, (freq.get(w) ?? 0) + 1)
  }
  return freq
}

function scoreUnit(unit: SummaryUnit, freq: Map<string, number>): number {
  const ws = words(unit.text)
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

function topicTitle(units: SummaryUnit[], index: number): string {
  const lead = [...units].sort((a, b) => a.start - b.start)[0]
  if (!lead) return `Part ${index + 1}`
  const sentence = firstSentence(lead.text)
  const parts = sentence.split(' ')
  const short = parts.slice(0, 8).join(' ')
  return parts.length > 8 ? `${short}…` : short
}

function keyPoint(unit: SummaryUnit, topicIndex: number, pointIndex: number): SummaryKeyPoint {
  return {
    id: `kp-${topicIndex}-${pointIndex}`,
    text: truncate(firstSentence(unit.text), 240),
    startTime: unit.start,
    ...(unit.duration > 0 ? { endTime: unit.start + unit.duration } : {}),
    segmentIds: unit.segmentIds,
  }
}

function toUnits(input: {
  segments: TranscriptSegment[]
  paragraphs?: ExtractiveParagraph[]
}): SummaryUnit[] {
  const paragraphs = (Array.isArray(input.paragraphs) ? input.paragraphs : [])
    .filter((p) => p && typeof p.text === 'string' && p.text.trim() && Number.isFinite(p.startTime))
    .map((p) => ({
      text: p.text.trim(),
      start: p.startTime,
      duration: Math.max(
        0,
        (Number.isFinite(p.endTime) ? p.endTime : p.startTime) - p.startTime,
      ),
      segmentIds: Array.isArray(p.segmentIds)
        ? p.segmentIds.filter((id): id is string => typeof id === 'string')
        : [],
    }))
  if (paragraphs.length) return paragraphs
  return input.segments.map((s) => ({
    text: s.text,
    start: s.start,
    duration: s.duration,
    segmentIds: [s.id],
  }))
}

export function extractiveSummary(input: {
  videoId: string
  title?: string
  segments: TranscriptSegment[]
  paragraphs?: ExtractiveParagraph[]
  untimed?: boolean
}): VideoSummary {
  const segments = (Array.isArray(input.segments) ? input.segments : []).filter(
    (s) => s && typeof s.id === 'string' && typeof s.text === 'string' && s.text.trim(),
  )
  const units = toUnits({ segments, paragraphs: input.paragraphs }).filter((u) => u.text.trim())
  if (!units.length) {
    throw new SummaryError('There is no transcript to summarize.', 400, 'no_transcript')
  }
  const timed = units.some(
    (u) => Number.isFinite(u.start) && (u.start > 0 || (Number.isFinite(u.duration) && u.duration > 0)),
  )
  if (input.untimed || !timed) {
    throw new SummaryError(
      'This transcript has no timestamps, so key points cannot be placed on the video. Import a timed transcript or configure Gemini for video analysis.',
      422,
      'transcript_untimed',
    )
  }

  const ordered = [...units].sort((a, b) => a.start - b.start)
  const duration = Math.max(...ordered.map((u) => u.start + u.duration))
  const freq = frequencies(ordered)
  const topicCount = Math.min(5, Math.max(2, Math.round(duration / 180)))
  const windowSize = duration / topicCount
  const topics: SummaryTopic[] = []
  const selected: SummaryUnit[] = []

  for (let i = 0; i < topicCount; i++) {
    const from = i * windowSize
    const to = i === topicCount - 1 ? duration + 1 : (i + 1) * windowSize
    const inWindow = ordered.filter((u) => u.start >= from && u.start < to)
    if (!inWindow.length) continue
    const picks = [...inWindow]
      .sort((a, b) => scoreUnit(b, freq) - scoreUnit(a, freq) || a.start - b.start)
      .slice(0, 3)
      .sort((a, b) => a.start - b.start)
    topics.push({
      id: `topic-${topics.length}`,
      title: topicTitle(picks, topics.length),
      keyPoints: picks.map((u, k) => keyPoint(u, topics.length, k)),
    })
    selected.push(...picks)
  }

  if (!topics.length) {
    const u = ordered[0]
    topics.push({
      id: 'topic-0',
      title: topicTitle([u], 0),
      keyPoints: [keyPoint(u, 0, 0)],
    })
    selected.push(u)
  }

  const overviewUnits = [...selected]
    .sort((a, b) => scoreUnit(b, freq) - scoreUnit(a, freq) || a.start - b.start)
    .slice(0, 3)
    .sort((a, b) => a.start - b.start)
  const overview = truncate(overviewUnits.map((u) => firstSentence(u.text)).join(' '), 500)

  return {
    videoId: input.videoId,
    overview,
    topics,
    transcriptHash: transcriptHash(segments),
    analysisSource: 'extractive',
    schemaVersion: 2,
    provider: 'extractive',
    createdAt: Date.now(),
  }
}
