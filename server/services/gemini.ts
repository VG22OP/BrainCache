/**
 * Gemini video intelligence. The model receives the public YouTube URL
 * directly, so analysis does not depend on BrainCache being able to download
 * captions. The API key stays on the local server.
 *
 * Uses the Interactions API (the May 2026 schema): the video arrives as a
 * `video` URI input, structured JSON is requested through `response_format`,
 * and long-running video analysis runs in the background with GET polling.
 *
 * Configuration:
 *   GEMINI_API_KEY  required
 *   GEMINI_MODEL    optional, defaults to gemini-3.8-flash
 */

import { setting } from '../context.js'
import { SummaryError, type SummaryKeyPoint, type SummaryTopic, type VideoSummary } from './ai.js'

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta'
const DEFAULT_MODEL = 'gemini-3.8-flash'
/** One create call plus background polling budget; video analysis is slow. */
const TIMEOUT_MS = 180_000
const POLL_INTERVAL_MS = 4_000
const REQUEST_TIMEOUT_MS = 30_000

/** Turn a Gemini HTTP failure into a message the user can act on. */
function geminiHttpError(status: number, detail: string): SummaryError {
  if (status === 401 || (status === 403 && /API_KEY|ACCESS_TOKEN|PERMISSION_DENIED/.test(detail))) {
    return new SummaryError(
      'Google rejected the Gemini API key. Add a valid key (it starts with “AIza”) in Settings → AI keys.',
      502,
      'gemini_bad_key',
    )
  }
  if (status === 429) {
    return new SummaryError(
      "Gemini's free limit for this model is used up for now. Try again later, or pick another model in Settings → AI keys.",
      502,
      'gemini_quota',
    )
  }
  return new SummaryError(`Gemini returned ${status}${detail ? `: ${detail.slice(0, 300)}` : ''}`, 502, 'gemini_failed')
}

export function geminiConfigured(): boolean {
  return !!setting('GEMINI_API_KEY')?.trim()
}

function config() {
  return {
    apiKey: setting('GEMINI_API_KEY')!.trim(),
    model: setting('GEMINI_MODEL')?.trim() || DEFAULT_MODEL,
  }
}

const PROMPT = `You are a video research assistant. Analyze the provided YouTube video and return a concise, grounded study outline.
Rules:
- Use only what is actually said or shown in the video. Never invent facts, quotes, topics or timestamps.
- Return 3-6 meaningful topics and 2-5 key points per topic.
- Every key point must include the timestamp where it occurs, formatted MM:SS or HH:MM:SS.
- The overview is 2-4 sentences on what the video is about.
- Prefer the speaker's actual meaning; do not turn a nuanced statement into a slogan.
- If the video is long, focus on the most important ideas rather than summarizing every minute.
- If the video is fragmentary or hard to understand, say so in the overview instead of guessing.`

const SCHEMA = {
  type: 'object',
  properties: {
    overview: { type: 'string' },
    topics: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          keyPoints: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string' },
                timestamp: { type: 'string', description: 'MM:SS or HH:MM:SS' },
              },
              required: ['text', 'timestamp'],
            },
          },
        },
        required: ['title', 'keyPoints'],
      },
    },
  },
  required: ['overview', 'topics'],
}

/**
 * Timestamped transcript generation, for videos whose original captions are
 * blocked or absent. The output is a model transcription of the spoken
 * content, not verbatim captions; clients must label it as such.
 */
const TRANSCRIPT_PROMPT = `You are a video transcription assistant. Produce a timestamped transcript of the spoken content in the provided YouTube video.
Rules:
- Transcribe what is actually said, in order. Never invent, complete or paraphrase beyond what a transcript needs.
- Each segment covers one sentence or a few spoken lines; start is the second in the video where it begins.
- Timestamps are seconds from the start of the video, expressed as numbers.
- Skip stretches with no speech; do not pad with invented text.
- If a word is unintelligible, write [inaudible] rather than guessing.
- If the video has no spoken content at all, return an empty segments array.`

const TRANSCRIPT_SCHEMA = {
  type: 'object',
  properties: {
    segments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          start: { type: 'number', description: 'Seconds from the start of the video' },
          text: { type: 'string' },
        },
        required: ['start', 'text'],
      },
    },
  },
  required: ['segments'],
}

function parseTimestamp(value: string): number | null {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!m) return null
  const h = m[1] ? Number(m[1]) : 0
  const min = Number(m[2])
  const sec = Number(m[3])
  if (min >= 60 || sec >= 60) return null
  return h * 3600 + min * 60 + sec
}

interface RawKeyPoint {
  text?: unknown
  timestamp?: unknown
}
interface RawTopic {
  title?: unknown
  keyPoints?: unknown
}
interface RawAnalysis {
  overview?: unknown
  topics?: unknown
}

function validate(raw: unknown, input: { videoId: string; duration?: number }): VideoSummary {
  const obj = (raw ?? {}) as RawAnalysis
  const overview = typeof obj.overview === 'string' ? obj.overview.trim().slice(0, 2000) : ''
  const topics: SummaryTopic[] = []
  if (Array.isArray(obj.topics)) {
    for (const t of obj.topics as RawTopic[]) {
      const title = typeof t?.title === 'string' ? t.title.trim().slice(0, 200) : ''
      if (!title || !Array.isArray(t?.keyPoints)) continue
      const keyPoints: SummaryKeyPoint[] = []
      for (const k of t.keyPoints as RawKeyPoint[]) {
        const text = typeof k?.text === 'string' ? k.text.trim().slice(0, 1000) : ''
        const timestamp = typeof k?.timestamp === 'string' ? parseTimestamp(k.timestamp) : null
        if (!text || timestamp == null) continue
        // Reject timestamps beyond the known video length (small tolerance for rounding).
        if (input.duration && input.duration > 0 && timestamp > input.duration + 5) continue
        keyPoints.push({
          id: `kp-${topics.length}-${keyPoints.length}`,
          text,
          startTime: timestamp,
          segmentIds: [],
        })
      }
      if (keyPoints.length) topics.push({ id: `topic-${topics.length}`, title, keyPoints })
    }
  }
  if (!overview && !topics.length) {
    throw new SummaryError(
      'Gemini did not return a usable overview or timestamped key points.',
      502,
      'gemini_invalid_response',
    )
  }
  return {
    videoId: input.videoId,
    overview,
    topics,
    transcriptHash: '',
    analysisSource: 'gemini',
    provider: 'gemini',
    model: config().model,
    createdAt: Date.now(),
  }
}

interface RawTranscriptSegment {
  start?: unknown
  text?: unknown
}

/** A Gemini-generated timestamped transcript: raw start/text pairs. */
export interface AiTranscript {
  videoId: string
  segments: Array<{ start: number; text: string }>
  model: string
  createdAt: number
}

/**
 * Validate Gemini's transcript JSON into usable segments: finite, in-range
 * timestamps and real text. Unusable entries are dropped rather than trusted;
 * if nothing survives, the generation failed, it did not produce a transcript.
 */
export function validateAiTranscript(
  raw: unknown,
  input: { videoId: string; duration?: number },
): Array<{ start: number; text: string }> {
  const obj = (raw ?? {}) as { segments?: unknown }
  const out: Array<{ start: number; text: string }> = []
  if (Array.isArray(obj.segments)) {
    for (const s of obj.segments as RawTranscriptSegment[]) {
      const start = typeof s?.start === 'number' ? s.start : NaN
      const text = typeof s?.text === 'string' ? s.text.trim().slice(0, 2000) : ''
      if (!text || !Number.isFinite(start) || start < 0) continue
      // Reject timestamps beyond the known video length (small tolerance for
      // rounding), so a hallucinated transcript cannot claim to outrun the video.
      if (input.duration && input.duration > 0 && start > input.duration + 5) continue
      out.push({ start: Math.round(start * 1000) / 1000, text })
    }
  }
  if (!out.length) {
    throw new SummaryError('Gemini did not return usable transcript segments.', 502, 'gemini_invalid_response')
  }
  out.sort((a, b) => a.start - b.start)
  return out
}

interface InteractionContent {
  type?: string
  text?: string
}

interface InteractionResponse {
  id?: string
  status?: string
  /** Convenience field: the model's output text, concatenated. */
  output_text?: string
  steps?: Array<{ type?: string; content?: InteractionContent[] }>
}

/**
 * Pull the model's text out of an Interactions API response. Prefers the
 * `output_text` convenience field, then the first `model_output` step.
 */
export function extractInteractionText(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const res = data as InteractionResponse
  if (typeof res.output_text === 'string' && res.output_text.trim()) return res.output_text
  for (const step of res.steps ?? []) {
    if (step?.type !== 'model_output') continue
    const text = (step.content ?? [])
      .map((c) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : ''))
      .join('')
    if (text.trim()) return text
  }
  return null
}

const PENDING_STATUSES = new Set(['queued', 'pending', 'running', 'in_progress'])
const FAILED_STATUSES = new Set(['failed', 'error', 'cancelled'])

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function authHeaders(apiKey: string): Record<string, string> {
  return { 'x-goog-api-key': apiKey }
}

export async function analyzeVideo(input: {
  videoId: string
  url: string
  title?: string
  duration?: number
}): Promise<VideoSummary> {
  if (!geminiConfigured()) {
    throw new SummaryError(
      'Gemini is not configured. Set GEMINI_API_KEY in .env (or the server environment; optionally GEMINI_MODEL).',
      503,
      'gemini_not_configured',
    )
  }
  const { apiKey, model } = config()
  const body = {
    model,
    input: [
      { type: 'video', uri: input.url },
      { type: 'text', text: `${PROMPT}${input.title ? `\n\nVideo title: ${input.title}` : ''}` },
    ],
    response_format: { type: 'text', mime_type: 'application/json', schema: SCHEMA },
    // Video analysis outlives a single request; run it in the background and
    // poll, as the API docs do for long videos.
    background: true,
  }

  const text = await runInteraction(apiKey, body, 'analysis')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new SummaryError('Gemini did not return valid JSON.', 502, 'gemini_invalid_json')
  }
  return validate(parsed, input)
}

/**
 * Run one Interactions API call to completion: create the interaction, poll
 * while it processes in the background, and return the model's text. Shared
 * by video analysis and AI transcript generation.
 */
async function runInteraction(apiKey: string, body: Record<string, unknown>, label: string): Promise<string> {
  const deadline = Date.now() + TIMEOUT_MS
  let interaction: InteractionResponse | null = null
  try {
    const res = await fetch(`${GEMINI_BASE}/interactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders(apiKey) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw geminiHttpError(res.status, detail)
    }
    interaction = (await res.json().catch(() => null)) as InteractionResponse | null
  } catch (e) {
    if (e instanceof SummaryError) throw e
    throw new SummaryError('Could not reach Gemini. Check the server connection and try again.', 502, 'gemini_unreachable')
  }

  while (interaction && !extractInteractionText(interaction) && Date.now() < deadline) {
    if (interaction.status && FAILED_STATUSES.has(interaction.status)) {
      throw new SummaryError(`Gemini ${label} failed (${interaction.status}).`, 502, 'gemini_failed')
    }
    if (!interaction.id || (interaction.status && !PENDING_STATUSES.has(interaction.status))) break
    await sleep(POLL_INTERVAL_MS)
    try {
      const res = await fetch(`${GEMINI_BASE}/interactions/${encodeURIComponent(interaction.id)}`, {
        headers: authHeaders(apiKey),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (!res.ok) {
        const detail = await res.text().catch(() => '')
        throw geminiHttpError(res.status, detail)
      }
      interaction = (await res.json().catch(() => null)) as InteractionResponse | null
    } catch (e) {
      if (e instanceof SummaryError) throw e
      throw new SummaryError('Could not reach Gemini while polling.', 502, 'gemini_unreachable')
    }
  }

  const text = extractInteractionText(interaction)
  if (!text) {
    if (interaction?.status && FAILED_STATUSES.has(interaction.status)) {
      throw new SummaryError(`Gemini ${label} failed (${interaction.status}).`, 502, 'gemini_failed')
    }
    if (interaction && PENDING_STATUSES.has(interaction.status ?? '')) {
      throw new SummaryError(`Gemini ${label} timed out. Try again in a moment.`, 502, 'gemini_timeout')
    }
    throw new SummaryError(`Gemini returned an empty ${label}.`, 502, 'gemini_empty')
  }
  return text
}

/**
 * Generate a timestamped transcript of the video's spoken content with Gemini,
 * for videos whose original captions are blocked or absent. The API key stays
 * on the local server; the result is a model transcription, not verbatim
 * captions, and the client stores and labels it as AI-generated.
 */
export async function generateAiTranscript(input: {
  videoId: string
  url: string
  title?: string
  duration?: number
}): Promise<AiTranscript> {
  if (!geminiConfigured()) {
    throw new SummaryError(
      'Gemini is not configured. Set GEMINI_API_KEY in .env (or the server environment; optionally GEMINI_MODEL).',
      503,
      'gemini_not_configured',
    )
  }
  const { apiKey, model } = config()
  const body = {
    model,
    input: [
      { type: 'video', uri: input.url },
      { type: 'text', text: `${TRANSCRIPT_PROMPT}${input.title ? `\n\nVideo title: ${input.title}` : ''}` },
    ],
    response_format: { type: 'text', mime_type: 'application/json', schema: TRANSCRIPT_SCHEMA },
    background: true,
  }
  const text = await runInteraction(apiKey, body, 'transcript')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new SummaryError('Gemini did not return valid JSON.', 502, 'gemini_invalid_json')
  }
  return { videoId: input.videoId, segments: validateAiTranscript(parsed, input), model, createdAt: Date.now() }
}
