/**
 * Optional video summarization. The provider is a plain OpenAI-compatible
 * chat-completions endpoint configured through environment variables; no key
 * ever reaches the browser. The model may only cite transcript segment ids,
 * and timestamps are derived from those segments here, so a summary cannot
 * invent a moment in the video.
 */

import { setting } from '../context.js'
import { transcriptHash, type TranscriptSegment } from './youtube.js'

export interface SummaryKeyPoint {
  id: string
  text: string
  startTime: number
  endTime?: number
  segmentIds: string[]
}

export interface SummaryTopic {
  id: string
  title: string
  keyPoints: SummaryKeyPoint[]
}

export interface VideoSummary {
  videoId: string
  overview: string
  topics: SummaryTopic[]
  transcriptHash: string
  /** Whether the analysis came from the video itself, its transcript, or extraction. */
  analysisSource?: 'gemini' | 'transcript' | 'extractive'
  /** Bumped when the extractive algorithm changes, so old caches regenerate. */
  schemaVersion?: number
  provider: string
  model?: string
  createdAt: number
}

export class SummaryError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message)
  }
}

const MAX_CHUNK_CHARS = 28_000
const MAX_CHUNKS = 8

export function summaryConfigured(): boolean {
  return !!setting('BRAINCACHE_AI_API_KEY')?.trim() && !!setting('BRAINCACHE_AI_MODEL')?.trim()
}

function config() {
  return {
    baseUrl: (setting('BRAINCACHE_AI_BASE_URL')?.trim() || 'https://api.openai.com/v1').replace(/\/$/, ''),
    apiKey: setting('BRAINCACHE_AI_API_KEY')!.trim(),
    model: setting('BRAINCACHE_AI_MODEL')!.trim(),
  }
}

const SYSTEM = `You organize a video transcript into a concise, grounded study outline.
Return ONLY a JSON object with this shape:
{
  "overview": "2-4 sentences on what the video is about",
  "topics": [
    {
      "title": "short topic name",
      "keyPoints": [
        { "text": "one clear sentence", "segmentIds": ["seg-12", "seg-13"] }
      ]
    }
  ]
}
Rules:
- Use only the supplied transcript. Never add facts, opinions or conclusions that are not in it.
- Every key point MUST cite 1-3 segment ids that support it. Never invent an id.
- 3-6 topics, 2-5 key points each. Keep each key point to one sentence.
- Prefer the speaker's actual meaning; do not turn a nuanced statement into a slogan.
- If the transcript is fragmentary, say so in the overview instead of guessing.`

function formatStamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

function chunkSegments(segments: TranscriptSegment[]): TranscriptSegment[][] {
  const chunks: TranscriptSegment[][] = []
  let current: TranscriptSegment[] = []
  let size = 0
  for (const s of segments) {
    const line = `${s.id} | ${formatStamp(s.start)} | ${s.text}\n`
    if (current.length && size + line.length > MAX_CHUNK_CHARS) {
      chunks.push(current)
      current = []
      size = 0
    }
    current.push(s)
    size += line.length
  }
  if (current.length) chunks.push(current)
  return chunks
}

function transcriptBlock(segments: TranscriptSegment[]): string {
  return segments.map((s) => `${s.id} | ${formatStamp(s.start)} | ${s.text}`).join('\n')
}

interface RawKeyPoint {
  text?: unknown
  segmentIds?: unknown
}
interface RawTopic {
  title?: unknown
  keyPoints?: unknown
}
interface RawSummary {
  overview?: unknown
  topics?: unknown
}

/**
 * Shared JSON-mode chat call for the local AI features. The key stays on the
 * server; callers validate the parsed object themselves.
 */
export async function callJsonModel(
  messages: Array<{ role: string; content: string }>,
  opts: { temperature?: number } = {},
): Promise<unknown> {
  const { baseUrl, apiKey, model } = config()
  let res: Response
  try {
    res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: opts.temperature ?? 0.2,
        response_format: { type: 'json_object' },
        messages,
      }),
      signal: AbortSignal.timeout(120_000),
    })
  } catch {
    throw new SummaryError('Could not reach the configured AI provider.', 502, 'ai_unreachable')
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new SummaryError(
      `The AI provider returned ${res.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`,
      502,
      'ai_failed',
    )
  }
  const body = (await res.json().catch(() => null)) as {
    choices?: Array<{ message?: { content?: string } }>
  } | null
  const content = body?.choices?.[0]?.message?.content
  if (!content) throw new SummaryError('The AI provider returned an empty response.', 502, 'ai_empty')
  try {
    return JSON.parse(content) as unknown
  } catch {
    throw new SummaryError('The AI provider did not return valid JSON.', 502, 'ai_invalid_json')
  }
}

async function callModel(messages: Array<{ role: string; content: string }>): Promise<RawSummary> {
  return (await callJsonModel(messages, { temperature: 0.2 })) as RawSummary
}

function validate(raw: RawSummary, segments: TranscriptSegment[]): { overview: string; topics: SummaryTopic[] } {
  const byId = new Map(segments.map((s) => [s.id, s]))
  const overview = typeof raw.overview === 'string' ? raw.overview.trim().slice(0, 2000) : ''
  const topics: SummaryTopic[] = []
  if (Array.isArray(raw.topics)) {
    for (const t of raw.topics as RawTopic[]) {
      const title = typeof t?.title === 'string' ? t.title.trim().slice(0, 200) : ''
      if (!title || !Array.isArray(t?.keyPoints)) continue
      const keyPoints: SummaryKeyPoint[] = []
      for (const k of t.keyPoints as RawKeyPoint[]) {
        const text = typeof k?.text === 'string' ? k.text.trim().slice(0, 1000) : ''
        if (!text) continue
        const ids = Array.isArray(k?.segmentIds)
          ? [...new Set((k.segmentIds as unknown[]).filter((id): id is string => typeof id === 'string' && byId.has(id)))]
          : []
        if (!ids.length) continue // ungrounded: drop it rather than invent a timestamp
        const cited = ids.map((id) => byId.get(id)!)
        const start = Math.min(...cited.map((s) => s.start))
        const end = Math.max(...cited.map((s) => s.start + (s.duration || 0)))
        keyPoints.push({
          id: `kp-${topics.length}-${keyPoints.length}`,
          text,
          startTime: start,
          endTime: end > start ? end : undefined,
          segmentIds: ids,
        })
      }
      if (keyPoints.length) topics.push({ id: `topic-${topics.length}`, title, keyPoints })
    }
  }
  if (!overview && !topics.length) {
    throw new SummaryError('The AI response did not contain a usable overview or grounded key points.', 502, 'ai_invalid_response')
  }
  return { overview, topics }
}

async function summarizeChunk(
  title: string | undefined,
  segments: TranscriptSegment[],
  part: number,
  total: number,
): Promise<RawSummary> {
  const header = [
    title ? `Video title: ${title}` : '',
    total > 1 ? `This is part ${part} of ${total} of the transcript.` : '',
    'Transcript segments (id | start | text):',
  ]
    .filter(Boolean)
    .join('\n')
  return callModel([
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `${header}\n${transcriptBlock(segments)}` },
  ])
}

async function mergeChunks(title: string | undefined, parts: RawSummary[]): Promise<RawSummary> {
  const compact = parts.map((p) => ({
    overview: p.overview,
    topics: Array.isArray(p.topics)
      ? (p.topics as RawTopic[]).map((t) => ({
          title: t?.title,
          keyPoints: Array.isArray(t?.keyPoints)
            ? (t.keyPoints as RawKeyPoint[]).map((k) => ({ text: k?.text, segmentIds: k?.segmentIds }))
            : [],
        }))
      : [],
  }))
  // Only ids the partial outlines actually cited need to be listed.
  const cited = new Set<string>()
  for (const p of parts) {
    for (const t of (p.topics as RawTopic[] | undefined) ?? []) {
      for (const k of (t?.keyPoints as RawKeyPoint[] | undefined) ?? []) {
        if (Array.isArray(k?.segmentIds)) {
          for (const id of k.segmentIds) if (typeof id === 'string') cited.add(id)
        }
      }
    }
  }
  return callModel([
    {
      role: 'system',
      content: `${SYSTEM}\nYou are merging partial outlines of one video. Keep only segment ids that appear in the supplied parts. Remove duplicates and order topics as they appear in the video.`,
    },
    {
      role: 'user',
      content: [
        title ? `Video title: ${title}` : '',
        `Valid segment ids: ${[...cited].join(', ')}`,
        `Partial outlines:\n${JSON.stringify(compact)}`,
      ]
        .filter(Boolean)
        .join('\n'),
    },
  ])
}

export async function summarizeTranscript(input: {
  videoId: string
  title?: string
  segments: TranscriptSegment[]
  /** The imported transcript has no timestamps; key points cannot be placed. */
  untimed?: boolean
}): Promise<VideoSummary> {
  if (!summaryConfigured()) {
    throw new SummaryError(
      'AI summarization is not configured. Set BRAINCACHE_AI_API_KEY and BRAINCACHE_AI_MODEL in .env (or the server environment; optionally BRAINCACHE_AI_BASE_URL for an OpenAI-compatible provider).',
      503,
      'ai_not_configured',
    )
  }
  if (input.untimed) {
    throw new SummaryError(
      'This transcript has no timestamps, so key points cannot be placed on the video. Import a timed transcript or configure Gemini for video analysis.',
      422,
      'transcript_untimed',
    )
  }
  const segments = input.segments.filter((s) => s && typeof s.id === 'string' && typeof s.text === 'string')
  if (!segments.length) {
    throw new SummaryError('There is no transcript to summarize.', 400, 'no_transcript')
  }
  const chunks = chunkSegments(segments)
  if (chunks.length > MAX_CHUNKS) {
    throw new SummaryError(
      `This transcript is too long to summarize in one pass (${chunks.length} parts). Try a shorter video.`,
      400,
      'transcript_too_long',
    )
  }
  const parts: RawSummary[] = []
  for (let i = 0; i < chunks.length; i++) {
    parts.push(await summarizeChunk(input.title, chunks[i], i + 1, chunks.length))
  }
  const merged = chunks.length === 1 ? parts[0] : await mergeChunks(input.title, parts)
  const { overview, topics } = validate(merged, segments)
  const { model } = config()
  return {
    videoId: input.videoId,
    overview,
    topics,
    transcriptHash: transcriptHash(segments),
    analysisSource: 'transcript',
    provider: 'openai-compatible',
    model,
    createdAt: Date.now(),
  }
}
