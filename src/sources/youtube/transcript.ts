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

/**
 * Replaceable transcript boundary. The current implementation asks the local
 * API server, which owns the YouTube fetch; the UI never scrapes YouTube.
 */
export interface TranscriptProvider {
  fetch(videoId: string): Promise<YouTubeInfo>
}

export const youtubeTranscriptProvider: TranscriptProvider = {
  async fetch(videoId) {
    const res = await fetch(`/api/youtube/${encodeURIComponent(videoId)}`)
    const body = await res.json().catch(() => null)
    if (!res.ok) throw new Error(body?.error ?? `YouTube request failed (${res.status})`)
    return body as YouTubeInfo
  },
}

const cache = new Map<string, Promise<YouTubeInfo>>()

/** Shared cache so remounting a window does not refetch a long transcript. */
export function fetchYouTubeInfo(videoId: string): Promise<YouTubeInfo> {
  let p = cache.get(videoId)
  if (!p) {
    p = youtubeTranscriptProvider.fetch(videoId)
    cache.set(videoId, p)
    p.catch(() => cache.delete(videoId))
  }
  return p
}
