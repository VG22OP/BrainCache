/**
 * YouTube transcript access. Everything that depends on YouTube's page format
 * lives here, so the rest of the app only sees the YouTubeInfo shape and this
 * module is the one thing to replace if YouTube changes its markup.
 */

export interface TranscriptSegment {
  start: number
  duration: number
  text: string
}

export interface YouTubeInfo {
  videoId: string
  title?: string
  channelName?: string
  thumbnailUrl?: string
  duration?: number
  language?: string
  segments: TranscriptSegment[]
  transcriptAvailable: boolean
  /** Why the transcript is missing, when it is. */
  transcriptReason?: string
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

/** 23:14, or 1:02:03 for long videos. */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

interface CaptionTrack {
  baseUrl?: string
  languageCode?: string
  kind?: string
}

interface PlayerResponse {
  playabilityStatus?: { status?: string; reason?: string }
  videoDetails?: {
    title?: string
    author?: string
    lengthSeconds?: string
    thumbnail?: { thumbnails?: Array<{ url?: string }> }
  }
  captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: CaptionTrack[] } }
}

/** Pull the JSON object assigned to `ytInitialPlayerResponse` out of the watch page. */
export function extractPlayerResponse(html: string): PlayerResponse | null {
  const marker = /ytInitialPlayerResponse\s*=\s*/.exec(html)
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
          return JSON.parse(html.slice(start, i + 1)) as PlayerResponse
        } catch {
          return null
        }
      }
    }
  }
  return null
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
    out.push({ start: (e.tStartMs ?? 0) / 1000, duration: (e.dDurationMs ?? 0) / 1000, text })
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

/** The older timedtext XML payload, used when json3 is not honoured. */
export function parseTranscriptXml(xml: string): TranscriptSegment[] {
  const out: TranscriptSegment[] = []
  const re = /<text\b([^>]*)>([\s\S]*?)<\/text>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const start = Number(/\bstart="([^"]+)"/.exec(m[1])?.[1])
    const dur = Number(/\bdur="([^"]+)"/.exec(m[1])?.[1])
    const text = decodeEntities(m[2].replace(/<[^>]+>/g, ''))
      .replace(/\s+/g, ' ')
      .trim()
    if (!text) continue
    out.push({ start: Number.isFinite(start) ? start : 0, duration: Number.isFinite(dur) ? dur : 0, text })
  }
  return out
}

async function get(url: string, acceptLanguage?: string): Promise<Response> {
  return fetch(url, {
    headers: {
      'user-agent': USER_AGENT,
      ...(acceptLanguage ? { 'accept-language': acceptLanguage } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  })
}

/**
 * Fetch a video's metadata and transcript. Playback problems throw a
 * YouTubeError with a message worth showing; a video that simply has no
 * captions resolves with `transcriptAvailable: false` and a reason, because
 * it can still be watched.
 */
export async function fetchYouTubeInfo(videoId: string): Promise<YouTubeInfo> {
  if (!VIDEO_ID.test(videoId)) throw new YouTubeError('That is not a valid YouTube video id.', 400, 'invalid_video_id')

  let html: string
  try {
    const res = await get(`https://www.youtube.com/watch?v=${videoId}&hl=en`, 'en-US,en;q=0.9')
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
  const info: YouTubeInfo = {
    videoId,
    title: details?.title,
    channelName: details?.author,
    thumbnailUrl: details?.thumbnail?.thumbnails?.at(-1)?.url,
    duration: details?.lengthSeconds ? Number(details.lengthSeconds) : undefined,
    segments: [],
    transcriptAvailable: false,
  }

  const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []
  const track = tracks.find((t) => t.kind !== 'asr') ?? tracks[0]
  if (!track?.baseUrl) {
    info.transcriptReason = 'This video has no captions, so there is no transcript to capture from.'
    return info
  }
  info.language = track.languageCode

  try {
    const url = new URL(track.baseUrl)
    url.searchParams.set('fmt', 'json3')
    const res = await get(url.toString())
    if (!res.ok) throw new Error(`status ${res.status}`)
    const body = await res.text()
    let segments: TranscriptSegment[] = []
    try {
      segments = parseTranscriptJson(JSON.parse(body))
    } catch {
      // Not JSON: fall through to the XML parser below.
    }
    if (!segments.length) segments = parseTranscriptXml(body)
    info.segments = segments
    info.transcriptAvailable = segments.length > 0
    if (!info.transcriptAvailable) info.transcriptReason = 'YouTube returned an empty transcript for this video.'
  } catch {
    info.transcriptReason = 'The transcript could not be downloaded from YouTube. Try again in a moment.'
  }
  return info
}
