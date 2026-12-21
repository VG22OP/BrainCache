/**
 * Store moment processing: turn a short window of a video (the seconds just
 * before the user tapped "Store moment") into the point that was made there,
 * plus the words behind it.
 *
 * Two paths, cheapest first:
 *   A. The client sends the window's transcript text (captions, or an earlier
 *      Gemini transcript). A text model distils the point; the quote is the
 *      transcript itself, so it stays verbatim.
 *   B. No transcript. Gemini watches only that clip of the public YouTube
 *      video (videoMetadata start/end offsets), so a 45 s moment costs a few
 *      thousand tokens instead of the whole video.
 *
 * Keys stay on this server. Errors carry `retryable`/`retryAfterMs` so the
 * client's moment queue knows whether to wait and try again.
 */

import { setting } from '../context.js'
import { callJsonModel, summaryConfigured } from './ai.js'
import { geminiConfigured } from './gemini.js'
import { formatTime } from './youtube.js'

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta'
const DEFAULT_MOMENT_MODEL = 'gemini-3.1-flash-lite'
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
/** Below this, a transcript window is too thin to distil; Gemini watches the clip instead. */
const MIN_TRANSCRIPT_CHARS = 40
const MAX_TRANSCRIPT_CHARS = 6000
const MAX_WINDOW_SECONDS = 180

export interface MomentRequest {
  videoId: string
  title?: string
  /** Window in seconds: start of the look-back and (just after) the tap. */
  start: number
  end: number
  /** The window's transcript text, when the client has one. */
  transcript?: string
}

export interface MomentResult {
  point: string
  quote: string
  /** How the point was produced. */
  via: 'transcript' | 'video'
  /** Where the quote's words come from. */
  quoteSource: 'captions' | 'ai'
}

export class MomentError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(message)
  }
}

export function momentsConfigured(): boolean {
  return summaryConfigured() || geminiConfigured()
}

const TRANSCRIPT_PROMPT = `You help a viewer keep notes while watching a video.
They pressed "save" at the END of the transcript window below. Identify the last complete point or idea the speaker made before that moment.
Return JSON {"point": string, "quote": string}:
- point: 1-2 sentences stating that idea clearly, as a note the viewer would want to keep. Use only what is in the text. No preamble like "The speaker says".
- quote: the exact sentence(s) from the window that carry this point, copied verbatim. Do not paraphrase or fix words.
If the window has no real point (small talk, music, ads), say so plainly in point and leave quote empty.`

const VIDEO_PROMPT = `You help a viewer keep notes while watching a video.
This is a short clip. They pressed "save" at the END of it.
Return JSON {"point": string, "quote": string}:
- quote: the words spoken in the clip, transcribed as accurately as you can (verbatim, no summarising). Empty if nothing is said.
- point: 1-2 sentences stating the last complete point or idea made in the clip, as a note the viewer would want to keep. Use only what is said or shown. If there is no real point (music, ads, silence), say so plainly.`

export async function processMoment(req: MomentRequest): Promise<MomentResult> {
  if (!VIDEO_ID.test(req.videoId)) throw new MomentError('That is not a valid YouTube video id.', 400, 'invalid_video_id', false)
  const start = Math.max(0, Math.floor(req.start))
  const end = Math.max(start + 1, Math.ceil(req.end))
  if (end - start > MAX_WINDOW_SECONDS) {
    throw new MomentError(`A moment window can be at most ${MAX_WINDOW_SECONDS} seconds.`, 400, 'window_too_long', false)
  }
  const transcript = (req.transcript ?? '').replace(/\s+/g, ' ').trim().slice(-MAX_TRANSCRIPT_CHARS)

  if (transcript.length >= MIN_TRANSCRIPT_CHARS) return fromTranscript(req, transcript, start, end)
  if (geminiConfigured()) return fromVideo(req, start, end)
  throw new MomentError(
    'No AI provider is set up for moments without a transcript. Set GEMINI_API_KEY in .env.',
    503,
    'not_configured',
    false,
  )
}

// ---------- A. From the transcript window ----------

async function fromTranscript(req: MomentRequest, transcript: string, start: number, end: number): Promise<MomentResult> {
  const header = `Video: ${req.title ?? req.videoId}\nWindow: ${formatTime(start)}–${formatTime(end)}\nTranscript window:\n`
  let raw: unknown
  if (summaryConfigured()) {
    try {
      raw = await callJsonModel(
        [
          { role: 'system', content: TRANSCRIPT_PROMPT },
          { role: 'user', content: header + transcript },
        ],
        { temperature: 0.2 },
      )
    } catch (e) {
      throw asMomentError(e)
    }
  } else if (geminiConfigured()) {
    raw = await geminiJson([{ text: `${TRANSCRIPT_PROMPT}\n\n${header}${transcript}` }])
  } else {
    // No AI at all: still save the exact words of the window.
    return { point: '', quote: transcript, via: 'transcript', quoteSource: 'captions' }
  }
  const { point, quote } = readResult(raw)
  // The quote must come from the transcript; if the model drifted, keep the whole window.
  const verbatim = quote && normalise(transcript).includes(normalise(quote)) ? quote : transcript
  return { point, quote: verbatim, via: 'transcript', quoteSource: 'captions' }
}

// ---------- B. From the video clip ----------

async function fromVideo(req: MomentRequest, start: number, end: number): Promise<MomentResult> {
  const raw = await geminiJson([
    {
      fileData: { fileUri: `https://www.youtube.com/watch?v=${req.videoId}` },
      videoMetadata: { startOffset: `${start}s`, endOffset: `${end}s` },
    },
    { text: `${VIDEO_PROMPT}\nVideo title: ${req.title ?? 'unknown'}. Clip: ${formatTime(start)}–${formatTime(end)}.` },
  ])
  const { point, quote } = readResult(raw)
  if (!point && !quote) throw new MomentError('Gemini returned nothing for this moment.', 502, 'empty', true)
  return { point, quote, via: 'video', quoteSource: 'ai' }
}

async function geminiJson(parts: object[]): Promise<unknown> {
  const apiKey = setting('GEMINI_API_KEY')!.trim()
  const model = setting('GEMINI_MOMENT_MODEL')?.trim() || setting('GEMINI_MODEL')?.trim() || DEFAULT_MOMENT_MODEL
  let res: Response
  try {
    res = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
      }),
      signal: AbortSignal.timeout(90_000),
    })
  } catch {
    throw new MomentError('Could not reach Gemini.', 502, 'unreachable', true)
  }
  const body = (await res.json().catch(() => null)) as GeminiBody | null
  if (!res.ok) throw geminiError(res.status, body)
  const text = body?.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? ''
  if (!text.trim()) throw new MomentError('Gemini returned an empty response.', 502, 'empty', true)
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new MomentError('Gemini did not return valid JSON.', 502, 'invalid_json', true)
  }
}

interface GeminiBody {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
  error?: { code?: number; status?: string; message?: string; details?: Array<{ retryDelay?: string; violations?: Array<{ quotaId?: string }> }> }
}

function geminiError(status: number, body: GeminiBody | null): MomentError {
  const err = body?.error
  const message = err?.message?.split('\n')[0] ?? `Gemini returned ${status}.`
  if (status === 429) {
    const delay = err?.details?.find((d) => d.retryDelay)?.retryDelay
    const retryAfterMs = delay ? Math.round(parseFloat(delay) * 1000) : 60_000
    const daily = err?.details?.some((d) => d.violations?.some((v) => /PerDay/i.test(v.quotaId ?? '')))
    return new MomentError(
      daily ? 'Gemini’s free daily limit for this model is used up.' : 'Gemini is rate limiting; trying again shortly.',
      429,
      daily ? 'daily_quota' : 'rate_limited',
      true,
      retryAfterMs,
    )
  }
  if (status === 400 || status === 403 || status === 404) {
    // Private/unlisted videos, bad keys and unknown models won't fix themselves.
    return new MomentError(`Gemini could not process this moment: ${message}`, status, 'rejected', false)
  }
  return new MomentError(`Gemini error: ${message}`, 502, 'gemini_failed', true)
}

/** Text-model failures (Groq) arrive as SummaryError; 429s are worth retrying. */
function asMomentError(e: unknown): MomentError {
  const message = e instanceof Error ? e.message : String(e)
  const limited = /\b429\b|rate limit|too many/i.test(message)
  const tooLarge = /\b413\b|too large/i.test(message)
  return new MomentError(message, limited ? 429 : 502, limited ? 'rate_limited' : 'ai_failed', !tooLarge, limited ? 30_000 : undefined)
}

function readResult(raw: unknown): { point: string; quote: string } {
  // Some models wrap the object in a one-element array.
  const obj = (Array.isArray(raw) ? raw[0] : raw) as { point?: unknown; quote?: unknown } | null
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')
  return { point: str(obj?.point, 800), quote: str(obj?.quote, 4000) }
}

function normalise(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}
