import { db } from '../../knowledge/db'
import type { TranscriptSegment, TranscriptStatus, TranscriptTrack, YouTubeTranscript } from '../../knowledge/models'

export interface YouTubeInfo {
  videoId: string
  title?: string
  channelName?: string
  thumbnailUrl?: string
  duration?: number
  language?: string
  segments: TranscriptSegment[]
  transcriptAvailable: boolean
  status: TranscriptStatus
  error?: string
  tracks: TranscriptTrack[]
  source: 'youtube' | 'proxy' | 'manual'
  hash: string
  /** Imported transcript had no timestamps. */
  untimed?: boolean
}

/**
 * Replaceable transcript boundary. The current implementation asks the local
 * API server, which owns the YouTube fetch; the UI never scrapes YouTube.
 */
export interface TranscriptProvider {
  fetch(videoId: string, opts?: { language?: string }): Promise<YouTubeInfo>
}

export const youtubeTranscriptProvider: TranscriptProvider = {
  async fetch(videoId, opts) {
    const q = opts?.language ? `?lang=${encodeURIComponent(opts.language)}` : ''
    const res = await fetch(`/api/youtube/${encodeURIComponent(videoId)}${q}`)
    const body = await res.json().catch(() => null)
    if (!res.ok) throw new Error(body?.error ?? `YouTube request failed (${res.status})`)
    return body as YouTubeInfo
  },
}

/** Successful transcripts are reused for a day; manual imports never expire. */
const TTL_MS = 24 * 60 * 60 * 1000

export function transcriptHash(segments: TranscriptSegment[]): string {
  let h = 0x811c9dc5
  for (const s of segments) {
    const text = `${s.start}\u0000${s.text}\u0001`
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function toStored(info: YouTubeInfo): YouTubeTranscript {
  return {
    videoId: info.videoId,
    title: info.title,
    channelName: info.channelName,
    thumbnailUrl: info.thumbnailUrl,
    duration: info.duration,
    language: info.language,
    segments: info.segments,
    status: info.status,
    error: info.error,
    tracks: info.tracks ?? [],
    source: info.source ?? 'youtube',
    fetchedAt: Date.now(),
    hash: info.hash || transcriptHash(info.segments),
    ...(info.untimed ? { untimed: true } : {}),
  }
}

export async function getCachedTranscript(videoId: string): Promise<YouTubeTranscript | undefined> {
  return db.youtubeTranscripts.get(videoId)
}

function isFresh(t: YouTubeTranscript): boolean {
  return t.status === 'ok' && (t.source === 'manual' || Date.now() - t.fetchedAt < TTL_MS)
}

/**
 * Return a cached transcript when it is still fresh, otherwise fetch one.
 * Failures are not cached, so Retry always makes a real request.
 */
export async function loadTranscript(
  videoId: string,
  opts: { language?: string; refresh?: boolean } = {},
): Promise<YouTubeTranscript> {
  if (!opts.refresh) {
    const cached = await getCachedTranscript(videoId)
    if (cached && isFresh(cached) && (!opts.language || cached.language === opts.language)) return cached
  }
  const info = await youtubeTranscriptProvider.fetch(videoId, { language: opts.language })
  const stored = toStored(info)
  if (stored.status === 'ok') await db.youtubeTranscripts.put(stored)
  return stored
}

export async function saveManualTranscript(
  videoId: string,
  text: string,
  language?: string,
): Promise<YouTubeTranscript> {
  const parsed = parseImportedTranscriptWithMeta(text)
  if (!parsed.segments.length) {
    throw new Error('No transcript text was found. Paste a VTT/SRT transcript, timestamped lines, or plain text.')
  }
  const stored: YouTubeTranscript = {
    videoId,
    language,
    segments: parsed.segments,
    status: 'ok',
    tracks: [],
    source: 'manual',
    fetchedAt: Date.now(),
    hash: transcriptHash(parsed.segments),
    ...(parsed.untimed ? { untimed: true } : {}),
  }
  await db.youtubeTranscripts.put(stored)
  return stored
}

export async function clearTranscriptCache(videoId: string): Promise<void> {
  await db.youtubeTranscripts.delete(videoId)
}

// ---------- Imported transcript formats ----------

function parseTimestamp(value: string): number | null {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(value.trim())
  if (!m) return null
  const h = m[1] ? Number(m[1]) : 0
  const min = Number(m[2])
  const sec = Number(m[3])
  const ms = m[4] ? Number(m[4].padEnd(3, '0')) : 0
  return h * 3600 + min * 60 + sec + ms / 1000
}

function decodeEntities(s: string): string {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) ? String.fromCodePoint(n) : m
    }
    return entities[code.toLowerCase()] ?? m
  })
}

function makeSegment(index: number, start: number, end: number | null, text: string, speaker?: string): TranscriptSegment {
  const round3 = (n: number) => Math.round(n * 1000) / 1000
  return {
    id: `seg-${index}`,
    start: round3(start),
    duration: end != null ? round3(Math.max(0, end - start)) : 0,
    text: text.replace(/\s+/g, ' ').trim(),
    ...(speaker ? { speaker } : {}),
  }
}

/** WebVTT, as copied from YouTube's transcript panel or a .vtt file. */
export function parseVtt(vtt: string): TranscriptSegment[] {
  const out: TranscriptSegment[] = []
  const blocks = vtt.replace(/\r\n/g, '\n').split(/\n{2,}/)
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim())
    if (!lines.length || /^(WEBVTT|NOTE|STYLE|REGION)\b/.test(lines[0])) continue
    const timing = lines.findIndex((l) => l.includes('-->'))
    if (timing < 0) continue
    const [from, to] = lines[timing].split('-->').map((s) => s.trim().split(/\s+/)[0])
    const start = parseTimestamp(from)
    if (start == null) continue
    const end = parseTimestamp(to)
    const raw = lines.slice(timing + 1).join(' ')
    const speaker = /<v\s+([^>]+)>/.exec(raw)?.[1]?.trim()
    const text = decodeEntities(raw.replace(/<[^>]+>/g, ' '))
    if (!text.trim()) continue
    out.push(makeSegment(out.length, start, end, text, speaker))
  }
  return out
}

/** SubRip (.srt), which many transcript tools export. */
export function parseSrt(srt: string): TranscriptSegment[] {
  const out: TranscriptSegment[] = []
  const blocks = srt.replace(/\r\n/g, '\n').split(/\n{2,}/)
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim())
    const timing = lines.findIndex((l) => l.includes('-->'))
    if (timing < 0) continue
    const [from, to] = lines[timing].split('-->').map((s) => s.trim().split(/\s+/)[0])
    const start = parseTimestamp(from)
    if (start == null) continue
    const end = parseTimestamp(to)
    const text = decodeEntities(lines.slice(timing + 1).join(' '))
    if (!text.trim()) continue
    out.push(makeSegment(out.length, start, end, text))
  }
  return out
}

/**
 * Timestamped plain text. Accepts `0:12 text` on one line, or a timestamp line
 * followed by its text (the shape YouTube's transcript panel copies).
 */
export function parseTimestampedText(text: string): TranscriptSegment[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const out: TranscriptSegment[] = []
  const stampOnly = /^\s*((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\s*$/
  const stampAndText = /^\s*((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\s+(.+)$/
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const both = stampAndText.exec(line)
    if (both) {
      const start = parseTimestamp(both[1])
      if (start != null) out.push(makeSegment(out.length, start, null, both[2]))
      continue
    }
    const only = stampOnly.exec(line)
    if (only) {
      const start = parseTimestamp(only[1])
      const next = lines[i + 1]?.trim()
      if (start != null && next && !stampOnly.test(next) && !stampAndText.test(next)) {
        out.push(makeSegment(out.length, start, null, next))
        i++
      }
    }
  }
  return out
}

/** Plain text without timestamps: keep the words, mark the transcript untimed. */
export function parsePlainText(text: string): TranscriptSegment[] {
  return text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, i) => ({ id: `seg-${i}`, start: 0, duration: 0, text: line }))
}

/** Detect and parse any transcript format the user pastes. */
export function parseImportedTranscriptWithMeta(text: string): {
  segments: TranscriptSegment[]
  untimed: boolean
} {
  const trimmed = text.trim()
  if (!trimmed) return { segments: [], untimed: false }
  if (/^WEBVTT\b/.test(trimmed)) return { segments: parseVtt(trimmed), untimed: false }
  if (/\d{1,2}:\d{2}:\d{2}[.,]\d{3}\s*-->/.test(trimmed)) return { segments: parseSrt(trimmed), untimed: false }
  const timed = parseTimestampedText(trimmed)
  if (timed.length) return { segments: timed, untimed: false }
  return { segments: parsePlainText(trimmed), untimed: true }
}

/** Detect and parse any transcript format the user pastes. */
export function parseImportedTranscript(text: string): TranscriptSegment[] {
  return parseImportedTranscriptWithMeta(text).segments
}
