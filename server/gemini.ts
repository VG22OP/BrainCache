/**
 * Gemini video intelligence. The model receives the public YouTube URL
 * directly, so analysis does not depend on BrainCache being able to download
 * captions. The API key stays on the local server.
 *
 * Configuration:
 *   GEMINI_API_KEY  required
 *   GEMINI_MODEL    optional, defaults to gemini-3.8-flash
 */

import { SummaryError, type SummaryKeyPoint, type SummaryTopic, type VideoSummary } from './ai.js'

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta'
const DEFAULT_MODEL = 'gemini-3.8-flash'

export function geminiConfigured(): boolean {
  return !!process.env.GEMINI_API_KEY?.trim()
}

function config() {
  return {
    apiKey: process.env.GEMINI_API_KEY!.trim(),
    model: process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL,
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
  type: 'OBJECT',
  properties: {
    overview: { type: 'STRING' },
    topics: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          title: { type: 'STRING' },
          keyPoints: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                text: { type: 'STRING' },
                timestamp: { type: 'STRING', description: 'MM:SS or HH:MM:SS' },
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
  const endpoint = `${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`
  const body = {
    contents: [
      {
        parts: [
          { file_data: { file_uri: input.url } },
          { text: `${PROMPT}${input.title ? `\n\nVideo title: ${input.title}` : ''}` },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: SCHEMA,
      temperature: 0.2,
    },
  }

  let res: Response
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(180_000),
    })
  } catch {
    throw new SummaryError('Could not reach Gemini. Check the server connection and try again.', 502, 'gemini_unreachable')
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new SummaryError(
      `Gemini returned ${res.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`,
      502,
      'gemini_failed',
    )
  }
  const data = (await res.json().catch(() => null)) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
  } | null
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? ''
  if (!text.trim()) throw new SummaryError('Gemini returned an empty analysis.', 502, 'gemini_empty')
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new SummaryError('Gemini did not return valid JSON.', 502, 'gemini_invalid_json')
  }
  return validate(parsed, input)
}
