const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/

/** Extract the canonical 11-character video id from common YouTube URL forms. */
export function parseYouTubeUrl(input: string): string | null {
  const raw = input.trim()
  if (!raw) return null
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    return null
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '')
  if (host === 'youtu.be') return validId(url.pathname.split('/').filter(Boolean)[0])
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (url.pathname === '/watch') return validId(url.searchParams.get('v'))
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts[0] === 'shorts' || parts[0] === 'embed' || parts[0] === 'live') return validId(parts[1])
  }
  return null
}

function validId(id: string | null | undefined): string | null {
  return id && VIDEO_ID.test(id) ? id : null
}

/** Canonical watch URL, optionally starting at a timestamp. */
export function youtubeWatchUrl(videoId: string, startTime?: number): string {
  const base = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`
  return startTime != null && startTime > 0 ? `${base}&t=${Math.floor(startTime)}` : base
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
