import type { Capture, ID, PersonalThought, ReflectionResult, Topic } from '../../knowledge/models'
import { formatTime } from './url'

export interface ReflectionCapturePayload {
  id: ID
  text: string
  sourceName: string
  locatorLabel: string
}

export interface ReflectionThoughtPayload {
  id: ID
  text: string
}

export interface ReflectionRequest {
  videoId: string
  title?: string
  focus?: string
  captures: ReflectionCapturePayload[]
  thoughts: ReflectionThoughtPayload[]
  topics: string[]
}

export interface BoundedReflectionContext {
  captures: ReflectionCapturePayload[]
  thoughts: ReflectionThoughtPayload[]
  topics: string[]
}

export class ReflectionServiceError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

const MAX_CAPTURES = 12
const MAX_THOUGHTS = 8
const MAX_TOPICS = 8

function locatorLabel(c: Capture): string {
  if (c.locator.kind === 'pdf') return `p. ${c.locator.page}`
  if (c.locator.kind === 'youtube') {
    return c.locator.untimed ? 'no timestamp' : formatTime(c.locator.startTime)
  }
  return 'source'
}

function focusTokens(focus?: string): string[] {
  return (focus ?? '').toLowerCase().match(/[a-z0-9]{3,}/g) ?? []
}

function score(text: string, tokens: string[]): number {
  if (!tokens.length) return 0
  const lower = text.toLowerCase()
  let hits = 0
  for (const token of tokens) if (lower.includes(token)) hits++
  return hits
}

/**
 * Bounded, deterministic retrieval: at most 12 captures and 8 thoughts,
 * ranked by focus-word overlap and then recency. No embeddings, no graph walk
 * beyond the topic links the user already made.
 */
export function buildReflectionContext(input: {
  captures: Capture[]
  thoughts: PersonalThought[]
  topics: Topic[]
  focus?: string
  maxCaptures?: number
  maxThoughts?: number
}): BoundedReflectionContext {
  const tokens = focusTokens(input.focus)
  const maxCaptures = input.maxCaptures ?? MAX_CAPTURES
  const maxThoughts = input.maxThoughts ?? MAX_THOUGHTS
  const captures = [...input.captures]
    .sort((a, b) => score(b.text, tokens) - score(a.text, tokens) || b.createdAt - a.createdAt)
    .slice(0, maxCaptures)
    .map((c) => ({
      id: c.id,
      text: c.text.slice(0, 1200),
      sourceName: c.sourceName,
      locatorLabel: locatorLabel(c),
    }))
  const thoughts = [...input.thoughts]
    .sort((a, b) => score(b.text, tokens) - score(a.text, tokens) || b.updatedAt - a.updatedAt)
    .slice(0, maxThoughts)
    .map((t) => ({ id: t.id, text: t.text.slice(0, 1200) }))
  const topics = [...new Set(input.topics.map((t) => t.name.trim()).filter(Boolean))].slice(
    0,
    MAX_TOPICS,
  )
  return { captures, thoughts, topics }
}

/** Ask the local API server for a reflection; the AI key never reaches the browser. */
export async function requestReflection(req: ReflectionRequest): Promise<ReflectionResult> {
  const res = await fetch('/api/reflect', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(req),
  })
  const body = await res.json().catch(() => null)
  if (!res.ok) {
    throw new ReflectionServiceError(
      body?.error ?? `Reflection request failed (${res.status})`,
      body?.code,
    )
  }
  return body as ReflectionResult
}
