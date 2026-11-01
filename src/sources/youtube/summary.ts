import { db } from '../../knowledge/db'
import type { TranscriptSegment, YouTubeSummary } from '../../knowledge/models'

export interface SummaryRequest {
  videoId: string
  /** Public YouTube URL for Gemini video understanding. */
  url: string
  title?: string
  duration?: number
  /** The transcript has no timestamps; transcript-based key points cannot be placed. */
  untimed?: boolean
  segments: TranscriptSegment[]
}

export class SummaryServiceError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

/** Ask the local API server to summarize; the AI key never reaches the browser. */
export async function generateSummary(req: SummaryRequest): Promise<YouTubeSummary> {
  const res = await fetch(`/api/youtube/${encodeURIComponent(req.videoId)}/summary`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      url: req.url,
      title: req.title,
      duration: req.duration,
      untimed: req.untimed,
      segments: req.segments,
    }),
  })
  const body = await res.json().catch(() => null)
  if (!res.ok) {
    throw new SummaryServiceError(body?.error ?? `Summary request failed (${res.status})`, body?.code)
  }
  const summary = body as YouTubeSummary
  await db.youtubeSummaries.put(summary)
  return summary
}

export async function getCachedSummary(videoId: string): Promise<YouTubeSummary | undefined> {
  return db.youtubeSummaries.get(videoId)
}

export function isSummaryStale(summary: YouTubeSummary, transcriptHash: string): boolean {
  // Video analysis is grounded in the video itself, not in a transcript hash.
  if (summary.analysisSource === 'gemini') return false
  return summary.transcriptHash !== transcriptHash
}

export async function deleteSummary(videoId: string): Promise<void> {
  await db.youtubeSummaries.delete(videoId)
}
