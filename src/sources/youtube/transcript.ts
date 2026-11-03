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

/** Response of POST /api/youtube/:id/transcript (server-side AiTranscript). */
export interface AiTranscriptResponse {
  videoId: string
  segments: Array<{ start: number; text: string }>
  model?: string
  createdAt?: number
}

/**
 * Replaceable AI-transcript boundary, mirroring `youtubeTranscriptProvider`.
 * The local server holds the Gemini key and talks to the Interactions API;
 * the browser never sees a credential.
 */
export interface AiTranscriptProvider {
  generate(videoId: string, input: { url?: string; title?: string; duration?: number }): Promise<AiTranscriptResponse>
}

export const aiTranscriptProvider: AiTranscriptProvider = {
  async generate(videoId, input) {
    const res = await fetch(`/api/youtube/${encodeURIComponent(videoId)}/transcript`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    const body = await res.json().catch(() => null)
    if (!res.ok) throw new Error(body?.error ?? `Transcript generation failed (${res.status})`)
    return body as AiTranscriptResponse
  },
}

/**
 * Video ids whose automatic Gemini generation was already attempted in this
 * browser session. The automatic fallback fires at most once per session, so a
 * failing video never hammers the endpoint; the Retry button opts into
 * another attempt through `allowAiTranscriptRetry`.
 */
const aiTranscriptAttempted = new Set<string>()

/** May this video's AI transcript be attempted now? Records the attempt. */
export function shouldAttemptAiTranscript(videoId: string): boolean {
  if (aiTranscriptAttempted.has(videoId)) return false
  aiTranscriptAttempted.add(videoId)
  return true
}

/** A user-initiated Retry may attempt generation again. */
export function allowAiTranscriptRetry(videoId: string): void {
  aiTranscriptAttempted.delete(videoId)
}

/** Successful transcripts are reused for a day; manual imports never expire. */
const TTL_MS = 24 * 60 * 60 * 1000

/**
 * Failed fetches are cached too, so a video whose captions the server could
 * not retrieve is not re-requested on every app open. `blocked` and
 * `no_captions` mean the server cannot get this video's captions at all, so
 * they stay cached for a week; the other statuses look transient or
 * data-dependent and are retried after an hour.
 */
const FAILURE_TTL_MS: Partial<Record<TranscriptStatus, number>> = {
  blocked: 7 * 24 * 60 * 60 * 1000,
  no_captions: 7 * 24 * 60 * 60 * 1000,
  download_failed: 60 * 60 * 1000,
  empty: 60 * 60 * 1000,
  unsupported_format: 60 * 60 * 1000,
  parse_failed: 60 * 60 * 1000,
}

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

/**
 * Dexie-backed transcript cache, kept behind a small object so the unit
 * tests can substitute an in-memory store instead of opening IndexedDB.
 */
export const transcriptStore = {
  get: (videoId: string): Promise<YouTubeTranscript | undefined> => db.youtubeTranscripts.get(videoId),
  put: (t: YouTubeTranscript): Promise<unknown> => db.youtubeTranscripts.put(t),
  delete: (videoId: string): Promise<void> => db.youtubeTranscripts.delete(videoId),
}

export async function getCachedTranscript(videoId: string): Promise<YouTubeTranscript | undefined> {
  return transcriptStore.get(videoId)
}

/** A cached row is fresh while the TTL of its class has not elapsed. */
export function isTranscriptFresh(t: YouTubeTranscript, now = Date.now()): boolean {
  // Manual imports and AI-generated transcripts never expire: regenerating an
  // AI transcript burns quota, and Retry / Import remain escape hatches.
  if (t.status === 'ok') return t.source === 'manual' || t.source === 'ai' || now - t.fetchedAt < TTL_MS
  const ttl = FAILURE_TTL_MS[t.status]
  return ttl != null && now - t.fetchedAt < ttl
}

/**
 * Return a cached transcript when it is still fresh, otherwise fetch one.
 * Failures are cached alongside successes, classified by status, so a video
 * known to be blocked is not re-requested every time the app opens. Pass
 * `refresh` to force a real request; the Retry button does.
 */
export async function loadTranscript(
  videoId: string,
  opts: { language?: string; refresh?: boolean } = {},
): Promise<YouTubeTranscript> {
  if (!opts.refresh) {
    const cached = await transcriptStore.get(videoId)
    if (cached && isTranscriptFresh(cached) && (!opts.language || cached.language === opts.language)) return cached
  }
  const info = await youtubeTranscriptProvider.fetch(videoId, { language: opts.language })
  const stored = toStored(info)
  await transcriptStore.put(stored)
  return stored
}

export async function saveManualTranscript(
  videoId: string,
  text: string,
  language?: string,
  format?: ImportFormat,
): Promise<YouTubeTranscript> {
  const parsed = parseImportedTranscriptWithMeta(text, format ? { format } : undefined)
  if (!parsed.segments.length) {
    const skippedNote = parsed.skipped
      ? ` ${parsed.skipped} block${parsed.skipped === 1 ? '' : 's'} could not be read.`
      : ''
    throw new Error(
      `No transcript text was found.${skippedNote} Paste a VTT/SRT transcript, timestamped lines, or plain text.`,
    )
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
  await transcriptStore.put(stored)
  return stored
}

export async function clearTranscriptCache(videoId: string): Promise<void> {
  await transcriptStore.delete(videoId)
}

/**
 * Store a Gemini-generated transcript. Stored like a manual import (it is
 * this video's transcript from now on) but with `source: 'ai'`, so the UI
 * labels it a model transcription with approximate timestamps rather than
 * verbatim captions.
 */
export async function saveAiTranscript(
  videoId: string,
  segments: Array<{ start: number; text: string }>,
): Promise<YouTubeTranscript> {
  // The server already validated and sorted these pairs; the re-check keeps
  // a malformed response from ever reaching storage.
  const usable = segments
    .filter((s) => Number.isFinite(s.start) && s.start >= 0 && typeof s.text === 'string' && !!s.text.trim())
    .sort((a, b) => a.start - b.start)
  if (!usable.length) throw new Error('The generated transcript was empty.')
  const parsed = usable.map((s, i) => makeSegment(i, s.start, null, s.text))
  deriveEndTimes(parsed)
  const stored: YouTubeTranscript = {
    videoId,
    segments: parsed,
    status: 'ok',
    tracks: [],
    source: 'ai',
    fetchedAt: Date.now(),
    hash: transcriptHash(parsed),
  }
  await transcriptStore.put(stored)
  return stored
}

// ---------- Imported transcript formats ----------

/** A parse result plus how many blocks had to be dropped as malformed. */
export interface ParsedTranscript {
  segments: TranscriptSegment[]
  /** Cue blocks or stamp lines that looked like content but could not be read. */
  skipped: number
}

/** Formats the import dialog can force, chosen from a file's extension. */
export type ImportFormat = 'vtt' | 'srt' | 'txt'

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

/**
 * Stamp-only formats carry no end times. Derive each segment's end from the
 * next segment's start so paragraphs, follow-playback and Store moment get
 * real boundaries. The data comes from the imported stamps themselves; the
 * last segment keeps duration 0 because its end is genuinely unknown.
 */
function deriveEndTimes(segments: TranscriptSegment[]): void {
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i].duration) continue
    const end = segments[i + 1].start
    if (end > segments[i].start) segments[i].duration = Math.round((end - segments[i].start) * 1000) / 1000
  }
}

/** WebVTT, as copied from YouTube's transcript panel or a .vtt file. */
export function parseVtt(vtt: string): ParsedTranscript {
  const out: TranscriptSegment[] = []
  let skipped = 0
  const blocks = vtt.replace(/\r\n/g, '\n').split(/\n{2,}/)
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim())
    if (!lines.length || /^(WEBVTT|NOTE|STYLE|REGION)\b/.test(lines[0])) continue
    const timing = lines.findIndex((l) => l.includes('-->'))
    if (timing < 0) continue
    const [from, to] = lines[timing].split('-->').map((s) => s.trim().split(/\s+/)[0])
    const start = parseTimestamp(from)
    if (start == null) {
      skipped++
      continue
    }
    const end = parseTimestamp(to)
    const raw = lines.slice(timing + 1).join(' ')
    const speaker = /<v\s+([^>]+)>/.exec(raw)?.[1]?.trim()
    const text = decodeEntities(raw.replace(/<[^>]+>/g, ' '))
    if (!text.trim()) {
      skipped++
      continue
    }
    out.push(makeSegment(out.length, start, end, text, speaker))
  }
  return { segments: out, skipped }
}

/** SubRip (.srt), which many transcript tools export. */
export function parseSrt(srt: string): ParsedTranscript {
  const out: TranscriptSegment[] = []
  let skipped = 0
  const blocks = srt.replace(/\r\n/g, '\n').split(/\n{2,}/)
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim())
    const timing = lines.findIndex((l) => l.includes('-->'))
    if (timing < 0) continue
    const [from, to] = lines[timing].split('-->').map((s) => s.trim().split(/\s+/)[0])
    const start = parseTimestamp(from)
    if (start == null) {
      skipped++
      continue
    }
    const end = parseTimestamp(to)
    // SRT exports can carry inline markup (<i>, <font …>) and ASS-style
    // overrides ({\an8}); neither belongs in the transcript text.
    const text = decodeEntities(
      lines
        .slice(timing + 1)
        .join(' ')
        .replace(/\{\\[^}]*\}/g, '')
        .replace(/<[^>]+>/g, ' '),
    )
    if (!text.trim()) {
      skipped++
      continue
    }
    out.push(makeSegment(out.length, start, end, text))
  }
  return { segments: out, skipped }
}

// A timestamp, optionally wrapped in brackets: `0:12`, `[00:12]`, `(0:12.5)`.
const stampOnly = /^\s*((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\s*$/
const stampAndText = /^\s*((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\s+(.+)$/

/** Unwrap `[00:12]` / `(0:12)` stamps so the plain-stamp regexes match them. */
function unwrapStamp(line: string): string {
  return line.replace(
    /^\s*[\[(]\s*((?:\d+:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\s*[\])]/,
    (_m, stamp: string) => `${stamp} `,
  )
}

/**
 * Timestamped plain text. Accepts `0:12 text` (also `[00:12] text`) on one
 * line, or a timestamp line followed by its text (the shape YouTube's
 * transcript panel copies). Lines without a timestamp continue the previous
 * segment, so pasted text that wraps over several lines keeps its words.
 */
export function parseTimestampedText(text: string): ParsedTranscript {
  const lines = text.replace(/\r\n/g, '\n').split('\n').map(unwrapStamp)
  const out: TranscriptSegment[] = []
  let skipped = 0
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
      // A stamp on its own line introduces the text on the next line; a stamp
      // with no text after it is counted as skipped, not silently dropped.
      if (start != null && next && !stampOnly.test(next)) {
        out.push(makeSegment(out.length, start, null, next))
        i++
      } else {
        skipped++
      }
      continue
    }
    // Lines before the first stamp cannot continue anything; count them so
    // the import preview can say how much was left out.
    if (out.length && line.trim()) {
      out[out.length - 1].text = `${out[out.length - 1].text} ${line.trim()}`.trim()
    } else if (line.trim()) {
      skipped++
    }
  }
  deriveEndTimes(out)
  return { segments: out, skipped }
}

/** Plain text without timestamps: keep the words, mark the transcript untimed. */
export function parsePlainText(text: string): ParsedTranscript {
  return {
    segments: text
      .split(/\n+/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, i) => ({ id: `seg-${i}`, start: 0, duration: 0, text: line })),
    skipped: 0,
  }
}

export interface ImportedTranscript extends ParsedTranscript {
  /** The transcript carried no timestamps; it imports as untimed text. */
  untimed: boolean
  /** The format that was parsed, for the import preview. */
  format: 'vtt' | 'srt' | 'timestamped' | 'text'
}

/**
 * Detect and parse any transcript format the user pastes, or parse a known
 * format when the import dialog passes the file's extension.
 */
export function parseImportedTranscriptWithMeta(
  text: string,
  opts: { format?: ImportFormat } = {},
): ImportedTranscript {
  const trimmed = text.trim()
  if (!trimmed) return { segments: [], skipped: 0, untimed: false, format: 'text' }
  if (opts.format === 'vtt') return { ...parseVtt(trimmed), untimed: false, format: 'vtt' }
  if (opts.format === 'srt') return { ...parseSrt(trimmed), untimed: false, format: 'srt' }
  if (opts.format === 'txt') {
    const timed = parseTimestampedText(trimmed)
    if (timed.segments.length) return { ...timed, untimed: false, format: 'timestamped' }
    return { ...parsePlainText(trimmed), untimed: true, format: 'text' }
  }
  // Auto-detect. A WEBVTT header is definitive; a full `HH:MM:SS,mmm -->` cue
  // line with a comma is the SubRip convention; any other `-->` line is a
  // headerless (cue-only) VTT. Otherwise: timestamped lines, or plain text.
  if (/^WEBVTT\b/.test(trimmed)) return { ...parseVtt(trimmed), untimed: false, format: 'vtt' }
  if (/\d{1,2}:\d{2}:\d{2},\d{3}\s*-->/.test(trimmed)) return { ...parseSrt(trimmed), untimed: false, format: 'srt' }
  if (/-->/.test(trimmed)) return { ...parseVtt(trimmed), untimed: false, format: 'vtt' }
  const timed = parseTimestampedText(trimmed)
  if (timed.segments.length) return { ...timed, untimed: false, format: 'timestamped' }
  return { ...parsePlainText(trimmed), untimed: true, format: 'text' }
}

/** Detect and parse any transcript format the user pastes. */
export function parseImportedTranscript(text: string): TranscriptSegment[] {
  return parseImportedTranscriptWithMeta(text).segments
}
