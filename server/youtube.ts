/**
 * YouTube transcript access. Everything that depends on YouTube's page format
 * lives here, so the rest of the app only sees the YouTubeInfo shape and this
 * module is the one thing to replace if YouTube changes its markup.
 *
 * Why the direct path can fail: YouTube's timedtext endpoint now requires a
 * proof-of-origin (PO) token for many videos. The player has one; a plain
 * server request does not, and YouTube answers with HTTP 200 and a zero-byte
 * body. We therefore try the player's own transcript panel endpoint first,
 * then the caption track, and finally an optional self-hosted proxy.
 */

export interface TranscriptSegment {
  id: string
  start: number
  duration: number
  text: string
  speaker?: string
}

export interface TranscriptTrack {
  languageCode: string
  name?: string
  kind: 'manual' | 'asr'
  isDefault?: boolean
}

export type TranscriptStatus =
  | 'ok'
  | 'no_captions'
  | 'blocked'
  | 'download_failed'
  | 'empty'
  | 'unsupported_format'
  | 'parse_failed'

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
  /** Actionable explanation when status is not `ok`. */
  error?: string
  tracks: TranscriptTrack[]
  source: 'youtube' | 'proxy' | 'manual'
  hash: string
}

export class YouTubeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message)
  }
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

/** Read lazily so `.env` loaded at startup is visible. */
function proxyUrl(): string | undefined {
  return process.env.BRAINCACHE_TRANSCRIPT_PROVIDER_URL?.trim()
}

/** 23:14, or 1:02:03 for long videos. */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

/** Stable, cheap hash of the transcript text; summaries store it to detect staleness. */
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

interface CaptionTrack {
  baseUrl?: string
  languageCode?: string
  kind?: string
  name?: { simpleText?: string; runs?: Array<{ text?: string }> }
}

interface PlayerResponse {
  playabilityStatus?: { status?: string; reason?: string }
  videoDetails?: {
    title?: string
    author?: string
    lengthSeconds?: string
    defaultAudioLanguage?: string
    thumbnail?: { thumbnails?: Array<{ url?: string }> }
  }
  captions?: {
    playerCaptionsTracklistRenderer?: {
      captionTracks?: CaptionTrack[]
      defaultAudioTrackIndex?: number
    }
  }
}

interface Ytcfg {
  INNERTUBE_CONTEXT?: { client?: Record<string, unknown> }
  INNERTUBE_CLIENT_VERSION?: string
  INNERTUBE_API_KEY?: string
}

/** Pull the JSON object assigned to `name = {...}` out of the watch page. */
export function extractJsonAfter(html: string, name: string): unknown | null {
  const marker = new RegExp(`${name}\\s*=\\s*`).exec(html)
  if (!marker) return null
  const start = marker.index + marker[0].length
  if (html[start] !== '{') return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < html.length; i++) {
    const ch = html[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

export function extractPlayerResponse(html: string): PlayerResponse | null {
  return extractJsonAfter(html, 'ytInitialPlayerResponse') as PlayerResponse | null
}

/** The page's own InnerTube config, used to call the transcript panel endpoint. */
export function extractYtcfg(html: string): Ytcfg | null {
  const re = /ytcfg\.set\((\{[\s\S]*?\})\);/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    try {
      const cfg = JSON.parse(m[1]) as Ytcfg
      if (cfg.INNERTUBE_CONTEXT) return cfg
    } catch {
      // Not the config blob; keep looking.
    }
  }
  return null
}

/** The `getTranscriptEndpoint` params embedded in the watch page. */
export function extractTranscriptParams(html: string): string | null {
  const data = extractJsonAfter(html, 'ytInitialData')
  if (!data) return null
  let found: string | null = null
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object' || found) return
    if (Array.isArray(node)) {
      for (const v of node) walk(v)
      return
    }
    const obj = node as Record<string, unknown>
    const endpoint = obj.getTranscriptEndpoint as { params?: string } | undefined
    if (endpoint?.params) {
      found = endpoint.params
      return
    }
    for (const v of Object.values(obj)) walk(v)
  }
  walk(data)
  return found
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function segment(id: number, start: number, duration: number, text: string, speaker?: string): TranscriptSegment {
  return {
    id: `seg-${id}`,
    start: round3(start),
    duration: round3(duration),
    text,
    ...(speaker ? { speaker } : {}),
  }
}

/** YouTube's `fmt=json3` caption payload. */
export function parseTranscriptJson(json: unknown): TranscriptSegment[] {
  const events = (json as { events?: unknown } | null)?.events
  if (!Array.isArray(events)) return []
  const out: TranscriptSegment[] = []
  for (const e of events as Array<{ tStartMs?: number; dDurationMs?: number; segs?: Array<{ utf8?: string }> }>) {
    const text = (e.segs ?? [])
      .map((s) => s.utf8 ?? '')
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
    if (!text) continue
    out.push(segment(out.length, (e.tStartMs ?? 0) / 1000, (e.dDurationMs ?? 0) / 1000, text))
  }
  return out
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) ? String.fromCodePoint(n) : m
    }
    return ENTITIES[code.toLowerCase()] ?? m
  })
}

function cleanXmlText(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Timedtext XML. Handles both the old srv1 shape (`<text start dur>`) and the
 * srv3 shape (`<p t d><s>…</s></p>`), which is what YouTube returns when it
 * ignores `fmt=json3`.
 */
export function parseTranscriptXml(xml: string): TranscriptSegment[] {
  const out: TranscriptSegment[] = []
  const textRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/g
  let m: RegExpExecArray | null
  while ((m = textRe.exec(xml))) {
    const start = Number(/\bstart="([^"]+)"/.exec(m[1])?.[1])
    const dur = Number(/\bdur="([^"]+)"/.exec(m[1])?.[1])
    const text = cleanXmlText(m[2])
    if (!text) continue
    out.push(segment(out.length, Number.isFinite(start) ? start : 0, Number.isFinite(dur) ? dur : 0, text))
  }
  if (out.length) return out

  const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/g
  while ((m = pRe.exec(xml))) {
    const start = Number(/\bt="([^"]+)"/.exec(m[1])?.[1])
    const dur = Number(/\bd="([^"]+)"/.exec(m[1])?.[1])
    const text = cleanXmlText(m[2])
    if (!text) continue
    out.push(segment(out.length, Number.isFinite(start) ? start / 1000 : 0, Number.isFinite(dur) ? dur / 1000 : 0, text))
  }
  return out
}

function parseTimestamp(value: string): number | null {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(value.trim())
  if (!m) return null
  const h = m[1] ? Number(m[1]) : 0
  const min = Number(m[2])
  const sec = Number(m[3])
  const ms = m[4] ? Number(m[4].padEnd(3, '0')) : 0
  return h * 3600 + min * 60 + sec + ms / 1000
}

/**
 * WebVTT captions. Used for `fmt=vtt` and for transcripts the user imports
 * from YouTube's own transcript panel.
 */
export function parseTranscriptVtt(vtt: string): TranscriptSegment[] {
  const out: TranscriptSegment[] = []
  const blocks = vtt.replace(/\r\n/g, '\n').split(/\n{2,}/)
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim())
    if (!lines.length) continue
    if (/^(WEBVTT|NOTE|STYLE|REGION)\b/.test(lines[0])) continue
    const timingIndex = lines.findIndex((l) => l.includes('-->'))
    if (timingIndex < 0) continue
    const [from, to] = lines[timingIndex].split('-->').map((s) => s.trim().split(/\s+/)[0])
    const start = parseTimestamp(from)
    const end = parseTimestamp(to)
    if (start == null) continue
    const raw = lines.slice(timingIndex + 1).join(' ')
    const speaker = /<v\s+([^>]+)>/.exec(raw)?.[1]?.trim()
    const text = decodeEntities(raw.replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim()
    if (!text) continue
    out.push(segment(out.length, start, end != null ? Math.max(0, end - start) : 0, text, speaker))
  }
  return out
}

/**
 * The `get_transcript` panel payload. Cue objects appear as either
 * `transcriptCueRenderer` (startOffsetMs/endOffsetMs) or
 * `transcriptSegmentRenderer` (startMs/endMs); both carry `snippet.runs`.
 */
export function parseTranscriptPanelJson(json: unknown): TranscriptSegment[] {
  const out: TranscriptSegment[] = []
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const v of node) walk(v)
      return
    }
    const obj = node as Record<string, unknown>
    const cue = obj.cue as { startOffsetMs?: number; endOffsetMs?: number } | undefined
    const startRaw = obj.startOffsetMs ?? obj.startMs ?? cue?.startOffsetMs
    const endRaw = obj.endOffsetMs ?? obj.endMs ?? cue?.endOffsetMs
    const snippet = obj.snippet as { runs?: Array<{ text?: string }> } | undefined
    if (startRaw != null && snippet?.runs) {
      const text = snippet.runs
        .map((r) => r.text ?? '')
        .join('')
        .replace(/\s+/g, ' ')
        .trim()
      if (text) {
        const start = Number(startRaw) / 1000
        const end = endRaw != null ? Number(endRaw) / 1000 : start
        out.push(segment(out.length, start, Math.max(0, end - start), text))
      }
      return
    }
    for (const v of Object.values(obj)) walk(v)
  }
  walk(json)
  return out
}

/** Parse whichever caption format the response actually contains. */
export function parseCaptionBody(body: string): { segments: TranscriptSegment[]; format: string } {
  const trimmed = body.trim()
  if (!trimmed) return { segments: [], format: 'empty' }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const json = JSON.parse(trimmed)
      const json3 = parseTranscriptJson(json)
      if (json3.length) return { segments: json3, format: 'json3' }
      const panel = parseTranscriptPanelJson(json)
      if (panel.length) return { segments: panel, format: 'panel' }
      return { segments: [], format: 'json' }
    } catch {
      return { segments: [], format: 'malformed-json' }
    }
  }
  if (/^WEBVTT\b/.test(trimmed)) return { segments: parseTranscriptVtt(trimmed), format: 'vtt' }
  if (/<text\b/.test(trimmed) || /<p\b[^>]*\bt=/.test(trimmed)) {
    return { segments: parseTranscriptXml(trimmed), format: 'xml' }
  }
  return { segments: [], format: 'unknown' }
}

function trackName(t: CaptionTrack): string | undefined {
  return t.name?.simpleText ?? t.name?.runs?.map((r) => r.text ?? '').join('')
}

function toTracks(player: PlayerResponse): TranscriptTrack[] {
  const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []
  const preferred = player.videoDetails?.defaultAudioLanguage
  return tracks.map((t) => ({
    languageCode: t.languageCode ?? 'und',
    name: trackName(t),
    kind: t.kind === 'asr' ? 'asr' : 'manual',
    isDefault: !!preferred && t.languageCode === preferred,
  }))
}

function pickTrack(player: PlayerResponse, language?: string): CaptionTrack | undefined {
  const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []
  const usable = tracks.filter((t) => t.baseUrl)
  if (!usable.length) return undefined
  if (language) {
    const exact = usable.find((t) => t.languageCode === language)
    if (exact) return exact
    const base = usable.find((t) => t.languageCode?.split('-')[0] === language.split('-')[0])
    if (base) return base
  }
  const preferred = player.videoDetails?.defaultAudioLanguage
  const original = usable.find((t) => t.kind !== 'asr' && t.languageCode === preferred)
  return original ?? usable.find((t) => t.kind !== 'asr') ?? usable[0]
}

async function get(url: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    headers: {
      'user-agent': USER_AGENT,
      'accept-language': 'en-US,en;q=0.9',
      ...headers,
    },
    signal: AbortSignal.timeout(20_000),
  })
}

async function fetchPanelTranscript(
  videoId: string,
  html: string,
  params: string | null,
): Promise<TranscriptSegment[]> {
  if (!params) return []
  const cfg = extractYtcfg(html)
  const context = cfg?.INNERTUBE_CONTEXT ?? {
    client: { clientName: 'WEB', clientVersion: '2.20250101.00.00', hl: 'en', gl: 'US' },
  }
  const version = cfg?.INNERTUBE_CLIENT_VERSION ?? (context.client?.clientVersion as string | undefined)
  const visitor = context.client?.visitorData as string | undefined
  const key = cfg?.INNERTUBE_API_KEY
  const res = await fetch('https://www.youtube.com/youtubei/v1/get_transcript?prettyPrint=false', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
      'accept-language': 'en-US,en;q=0.9',
      origin: 'https://www.youtube.com',
      referer: `https://www.youtube.com/watch?v=${videoId}`,
      'x-youtube-client-name': '1',
      ...(version ? { 'x-youtube-client-version': version } : {}),
      ...(visitor ? { 'x-goog-visitor-id': visitor } : {}),
      ...(key ? { 'x-goog-api-key': key } : {}),
    },
    body: JSON.stringify({ context, params }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) return []
  const body = await res.text()
  if (!body.trim()) return []
  try {
    return parseTranscriptPanelJson(JSON.parse(body))
  } catch {
    return []
  }
}

async function fetchTrackTranscript(
  track: CaptionTrack,
  videoId: string,
): Promise<{ segments: TranscriptSegment[]; status: TranscriptStatus; error?: string }> {
  if (!track.baseUrl) return { segments: [], status: 'no_captions' }
  let sawBody = false
  let lastFormat = ''
  for (const fmt of ['json3', 'srv3', 'vtt']) {
    const url = new URL(track.baseUrl)
    url.searchParams.set('fmt', fmt)
    let res: Response
    try {
      res = await get(url.toString(), {
        referer: `https://www.youtube.com/watch?v=${videoId}`,
        origin: 'https://www.youtube.com',
      })
    } catch {
      return { segments: [], status: 'download_failed', error: 'Could not reach YouTube to download the captions.' }
    }
    if (!res.ok) {
      return { segments: [], status: 'download_failed', error: `YouTube returned ${res.status} for the captions.` }
    }
    const body = await res.text()
    if (!body.trim()) continue
    sawBody = true
    const parsed = parseCaptionBody(body)
    lastFormat = parsed.format
    if (parsed.segments.length) return { segments: parsed.segments, status: 'ok' }
  }
  if (!sawBody) {
    return {
      segments: [],
      status: 'blocked',
      error:
        'YouTube returned an empty caption file. Its player has a proof-of-origin token that a server request does not, so the captions cannot be downloaded directly.',
    }
  }
  return {
    segments: [],
    status: lastFormat === 'unknown' || lastFormat === 'malformed-json' ? 'unsupported_format' : 'parse_failed',
    error: `YouTube returned captions in a format BrainCache could not read (${lastFormat || 'unknown'}).`,
  }
}

interface ProxyResponse {
  language?: string
  segments?: Array<{ start?: number; duration?: number; text?: string; speaker?: string }>
  transcript?: Array<{ start?: number; duration?: number; text?: string; speaker?: string }>
}

async function fetchProxyTranscript(videoId: string, language?: string): Promise<TranscriptSegment[]> {
  const proxy = proxyUrl()
  if (!proxy) return []
  const url = new URL(proxy)
  url.searchParams.set('videoId', videoId)
  if (language) url.searchParams.set('lang', language)
  const res = await get(url.toString())
  if (!res.ok) throw new Error(`Transcript provider returned ${res.status}`)
  const body = (await res.json()) as ProxyResponse
  const raw = body.segments ?? body.transcript ?? []
  return raw
    .map((s, i) => ({
      id: `seg-${i}`,
      start: Number(s.start ?? 0),
      duration: Number(s.duration ?? 0),
      text: String(s.text ?? '').replace(/\s+/g, ' ').trim(),
      ...(s.speaker ? { speaker: s.speaker } : {}),
    }))
    .filter((s) => s.text)
}

/**
 * Fetch a video's metadata and transcript. Playback problems throw a
 * YouTubeError with a message worth showing; transcript problems resolve with
 * a status and an actionable error, because the video can still be watched.
 */
export async function fetchYouTubeInfo(videoId: string, opts: { language?: string } = {}): Promise<YouTubeInfo> {
  if (!VIDEO_ID.test(videoId)) throw new YouTubeError('That is not a valid YouTube video id.', 400, 'invalid_video_id')

  let html: string
  try {
    const res = await get(`https://www.youtube.com/watch?v=${videoId}&hl=en`, { 'accept-language': 'en-US,en;q=0.9' })
    if (!res.ok) throw new YouTubeError(`YouTube returned ${res.status}. Try again in a moment.`, 502, 'youtube_unreachable')
    html = await res.text()
  } catch (e) {
    if (e instanceof YouTubeError) throw e
    throw new YouTubeError('Could not reach YouTube. Check your connection and try again.', 502, 'youtube_unreachable')
  }

  const player = extractPlayerResponse(html)
  if (!player) {
    throw new YouTubeError(
      'YouTube did not return video data. It may be blocking this network; try again later.',
      502,
      'youtube_unreadable',
    )
  }

  const status = player.playabilityStatus?.status
  if (status && status !== 'OK') {
    const reason = player.playabilityStatus?.reason
    if (status === 'LOGIN_REQUIRED') {
      throw new YouTubeError(
        reason ? `YouTube requires sign-in: ${reason}` : 'This video is private or age-restricted.',
        403,
        'youtube_login_required',
      )
    }
    throw new YouTubeError(reason ? `This video cannot be played: ${reason}` : 'This video is unavailable.', 404, 'youtube_unavailable')
  }

  const details = player.videoDetails
  const tracks = toTracks(player)
  const info: YouTubeInfo = {
    videoId,
    title: details?.title,
    channelName: details?.author,
    thumbnailUrl: details?.thumbnail?.thumbnails?.at(-1)?.url,
    duration: details?.lengthSeconds ? Number(details.lengthSeconds) : undefined,
    segments: [],
    transcriptAvailable: false,
    status: 'no_captions',
    tracks,
    source: 'youtube',
    hash: transcriptHash([]),
  }

  if (!tracks.length) {
    info.error = 'This video has no captions, so there is no transcript to capture from.'
    return info
  }

  // 1. The player's own transcript panel endpoint (the same data the YouTube
  //    transcript sidebar shows). This is the most faithful path when allowed.
  try {
    const panel = await fetchPanelTranscript(videoId, html, extractTranscriptParams(html))
    if (panel.length) {
      info.segments = panel
      info.transcriptAvailable = true
      info.status = 'ok'
      info.language = pickTrack(player, opts.language)?.languageCode
      info.hash = transcriptHash(panel)
      return info
    }
  } catch {
    // Fall through to the caption track.
  }

  // 2. The caption track itself, trying every format YouTube may return.
  const track = pickTrack(player, opts.language)
  if (track) {
    info.language = track.languageCode
    const result = await fetchTrackTranscript(track, videoId)
    if (result.segments.length) {
      info.segments = result.segments
      info.transcriptAvailable = true
      info.status = 'ok'
      info.hash = transcriptHash(result.segments)
      return info
    }
    info.status = result.status
    info.error = result.error
  }

  // 3. An optional self-hosted provider (cookies / PO token / proxy).
  if (proxyUrl()) {
    try {
      const proxied = await fetchProxyTranscript(videoId, opts.language)
      if (proxied.length) {
        info.segments = proxied
        info.transcriptAvailable = true
        info.status = 'ok'
        info.source = 'proxy'
        info.hash = transcriptHash(proxied)
        return info
      }
      info.status = 'empty'
      info.error = 'The configured transcript provider returned no captions for this video.'
    } catch (e) {
      info.status = 'download_failed'
      info.error = `The configured transcript provider failed: ${e instanceof Error ? e.message : String(e)}`
    }
  }

  if (!info.error) {
    info.error = 'BrainCache could not retrieve captions for this video.'
  }
  return info
}
