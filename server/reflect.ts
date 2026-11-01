/**
 * Reflective thinking partner. It receives a small, bounded set of the user's
 * own captures and thoughts and returns one grounded connection plus one
 * question. It never writes to the knowledge base; saving is a separate,
 * explicit user action in the browser.
 */

import { callJsonModel, SummaryError, summaryConfigured } from './ai.js'

export interface ReflectionCaptureInput {
  id: string
  text: string
  sourceName?: string
  locatorLabel?: string
}

export interface ReflectionThoughtInput {
  id: string
  text: string
}

export interface ReflectionInput {
  videoId: string
  title?: string
  focus?: string
  captures: ReflectionCaptureInput[]
  thoughts: ReflectionThoughtInput[]
  topics: string[]
}

export interface ReflectionOutput {
  relatedThoughtId?: string
  relatedThoughtText?: string
  relatedCaptureId?: string
  newInformation: string
  question: string
  note?: string
}

const MAX_CAPTURES = 12
const MAX_THOUGHTS = 8
const MAX_TOPICS = 8

const SYSTEM = `You are a reflective thinking partner, not a chatbot.
You receive a small set of the user's own captures from one video and their own earlier thoughts.
Return ONLY a JSON object with this shape:
{
  "relatedThoughtId": "id of one supplied thought, or omit",
  "relatedCaptureId": "id of one supplied capture, or omit",
  "newInformation": "one or two sentences connecting the captures to the user's thinking",
  "question": "one open question that helps the user think further",
  "note": "optional short note, or omit"
}
Rules:
- Use only the supplied captures and thoughts. Never invent facts, quotes, timestamps, sources or ids.
- Do not present a capture as a verbatim quotation; paraphrase the idea instead.
- The question must be specific to this material, not a generic prompt.
- If the supplied material does not support a connection, say so plainly in newInformation and ask what the user noticed.
- Never claim to have changed, saved or organized anything.`

function validate(raw: unknown, input: ReflectionInput): ReflectionOutput {
  const obj = (raw ?? {}) as Record<string, unknown>
  const newInformation =
    typeof obj.newInformation === 'string' ? obj.newInformation.trim().slice(0, 1200) : ''
  const question = typeof obj.question === 'string' ? obj.question.trim().slice(0, 600) : ''
  if (!newInformation || !question) {
    throw new SummaryError(
      'The AI response did not contain a usable reflection.',
      502,
      'ai_invalid_response',
    )
  }
  const thoughtIds = new Set(input.thoughts.map((t) => t.id))
  const captureIds = new Set(input.captures.map((c) => c.id))
  const relatedThoughtId =
    typeof obj.relatedThoughtId === 'string' && thoughtIds.has(obj.relatedThoughtId)
      ? obj.relatedThoughtId
      : undefined
  const relatedCaptureId =
    typeof obj.relatedCaptureId === 'string' && captureIds.has(obj.relatedCaptureId)
      ? obj.relatedCaptureId
      : undefined
  const relatedThoughtText = relatedThoughtId
    ? input.thoughts.find((t) => t.id === relatedThoughtId)?.text
    : undefined
  const note = typeof obj.note === 'string' ? obj.note.trim().slice(0, 600) || undefined : undefined
  return {
    ...(relatedThoughtId ? { relatedThoughtId } : {}),
    ...(relatedThoughtText ? { relatedThoughtText } : {}),
    ...(relatedCaptureId ? { relatedCaptureId } : {}),
    newInformation,
    question,
    ...(note ? { note } : {}),
  }
}

export async function reflectOnVideo(input: ReflectionInput): Promise<ReflectionOutput> {
  if (!summaryConfigured()) {
    throw new SummaryError(
      'Reflection is not configured. Set BRAINCACHE_AI_API_KEY and BRAINCACHE_AI_MODEL in .env (or the server environment).',
      503,
      'ai_not_configured',
    )
  }
  const captures = (Array.isArray(input.captures) ? input.captures : [])
    .filter((c) => c && typeof c.id === 'string' && typeof c.text === 'string' && c.text.trim())
    .slice(0, MAX_CAPTURES)
  const thoughts = (Array.isArray(input.thoughts) ? input.thoughts : [])
    .filter((t) => t && typeof t.id === 'string' && typeof t.text === 'string' && t.text.trim())
    .slice(0, MAX_THOUGHTS)
  if (!captures.length && !thoughts.length) {
    throw new SummaryError(
      'Capture something from the video or write a thought first.',
      400,
      'no_context',
    )
  }
  const context = {
    video: { videoId: input.videoId, title: input.title ?? '' },
    focus: typeof input.focus === 'string' ? input.focus.trim() || undefined : undefined,
    topics: (Array.isArray(input.topics) ? input.topics : []).slice(0, MAX_TOPICS),
    captures: captures.map((c) => ({
      id: c.id,
      text: c.text.slice(0, 1200),
      source: c.sourceName,
      at: c.locatorLabel,
    })),
    thoughts: thoughts.map((t) => ({ id: t.id, text: t.text.slice(0, 1200) })),
  }
  const raw = await callJsonModel(
    [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: JSON.stringify(context) },
    ],
    { temperature: 0.4 },
  )
  return validate(raw, { ...input, captures, thoughts })
}
