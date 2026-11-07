import type { Capture, ID, MomentProcessing } from '../../knowledge/models'
import { useWorkspace } from '../../stores/workspace'
import { syncService } from '../../sync/syncService'

/**
 * Background processing for Store moment. A moment is saved instantly with its
 * time window; this queue then asks the server for the point made in that
 * window (from the transcript, or Gemini watching just that clip) and only
 * then hands the capture to the Notion outbox.
 *
 * State lives on the capture itself (`capture.processing`), so the queue
 * survives reloads. A moment is never held back indefinitely: if processing
 * can't succeed, it still syncs as a bookmark and can be re-processed later.
 */

const MAX_ATTEMPTS = 5
const MAX_BACKOFF_MS = 10 * 60_000
/** Waiting longer than this (e.g. a daily quota reset) isn't worth holding a moment back for. */
const GIVE_UP_WAIT_MS = 15 * 60_000

interface MomentResponse {
  point: string
  quote: string
  via: 'transcript' | 'video'
  quoteSource: 'captions' | 'ai'
}

class MomentFailure extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(message)
  }
}

export function isProcessing(c: Capture) {
  return c.processing?.status === 'pending' || c.processing?.status === 'running'
}

class MomentQueue {
  private running = false
  private timer: number | undefined
  private started = false

  /** Resume moments left pending or interrupted mid-request by a reload. */
  init() {
    if (this.started) return
    this.started = true
    const ws = useWorkspace()
    for (const c of ws.captures.values()) {
      if (c.processing?.status === 'running') this.setProcessing(c.id, { status: 'pending', nextAttemptAt: Date.now() })
    }
    window.addEventListener('online', () => this.kick())
    this.kick()
  }

  /** Called right after Store moment saved a new capture. */
  add(_captureId: ID) {
    this.kick()
  }

  /** Try a failed (or finished) moment again, e.g. after the Gemini quota reset. */
  reprocess(captureId: ID) {
    const c = useWorkspace().captures.get(captureId)
    if (!c || isProcessing(c)) return
    this.setProcessing(captureId, { status: 'pending', attempts: 0, nextAttemptAt: Date.now(), error: undefined })
    this.kick()
  }

  private setProcessing(captureId: ID, patch: Partial<MomentProcessing>) {
    const ws = useWorkspace()
    const c = ws.captures.get(captureId)
    if (!c) return null
    const base: MomentProcessing = c.processing ?? { status: 'pending', attempts: 0, nextAttemptAt: Date.now(), updatedAt: Date.now() }
    return ws.patchCapture(captureId, { processing: { ...base, ...patch, updatedAt: Date.now() } })
  }

  private kick() {
    clearTimeout(this.timer)
    if (!this.running) void this.run()
  }

  private due(): Capture[] {
    const now = Date.now()
    return [...useWorkspace().captures.values()]
      .filter((c) => c.processing?.status === 'pending' && c.processing.nextAttemptAt <= now)
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  private async run() {
    this.running = true
    try {
      for (let batch = this.due(); batch.length; batch = this.due()) {
        for (const c of batch) {
          if (!navigator.onLine) return
          await this.process(c)
        }
      }
    } finally {
      this.running = false
      this.scheduleNext()
    }
  }

  private scheduleNext() {
    const next = [...useWorkspace().captures.values()]
      .filter((c) => c.processing?.status === 'pending')
      .map((c) => c.processing!.nextAttemptAt)
      .sort((a, b) => a - b)[0]
    if (next === undefined) return
    clearTimeout(this.timer)
    this.timer = window.setTimeout(() => this.kick(), Math.max(0, next - Date.now()))
  }

  private async process(c: Capture) {
    if (c.locator.kind !== 'youtube') return
    const ws = useWorkspace()
    const attempts = (c.processing?.attempts ?? 0) + 1
    this.setProcessing(c.id, { status: 'running', attempts })
    try {
      const res = await this.request(c)
      const current = ws.captures.get(c.id)
      if (!current) return // deleted while processing
      const quote = res.quote.trim()
      ws.patchCapture(c.id, {
        text: res.point || quote || current.text,
        originalText: quote || undefined,
        transcriptUnavailable: undefined,
        locator: res.quoteSource === 'ai' ? { ...current.locator, aiTranscript: true } as Capture['locator'] : current.locator,
      })
      this.setProcessing(c.id, { status: 'done', via: res.via, error: undefined })
      await this.sync(c.id)
    } catch (e) {
      const f = e instanceof MomentFailure ? e : new MomentFailure(e instanceof Error ? e.message : String(e), true)
      const backoff = Math.min(MAX_BACKOFF_MS, 5_000 * 2 ** (attempts - 1))
      const wait = f.retryAfterMs ?? backoff
      if (f.retryable && attempts < MAX_ATTEMPTS && wait <= GIVE_UP_WAIT_MS) {
        this.setProcessing(c.id, { status: 'pending', nextAttemptAt: Date.now() + wait, error: f.message })
        return
      }
      // Give up for now, but don't lose the moment: sync what we have.
      const current = ws.captures.get(c.id)
      if (!current) return
      const words = current.originalText?.trim()
      ws.patchCapture(c.id, {
        text: words || 'Transcript unavailable',
        transcriptUnavailable: words ? undefined : true,
      })
      this.setProcessing(c.id, { status: 'failed', error: f.message })
      await this.sync(c.id)
    }
  }

  private async request(c: Capture): Promise<MomentResponse> {
    if (c.locator.kind !== 'youtube') throw new MomentFailure('Not a video moment', false)
    const ws = useWorkspace()
    const source = ws.sources.get(c.sourceId)
    let res: Response
    try {
      res = await fetch(`/api/youtube/${encodeURIComponent(c.locator.videoId)}/moment`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: source?.name ?? c.sourceName,
          start: c.locator.startTime,
          end: c.locator.endTime ?? c.locator.startTime,
          ...(c.originalText ? { transcript: c.originalText } : {}),
        }),
      })
    } catch {
      throw new MomentFailure('Local server unreachable — is `npm run dev` running?', true)
    }
    const body = (await res.json().catch(() => null)) as (MomentResponse & { error?: string; retryable?: boolean; retryAfterMs?: number }) | null
    if (!body && res.status >= 500) throw new MomentFailure('Local server unreachable — is `npm run dev` running?', true)
    if (!res.ok || !body) {
      throw new MomentFailure(body?.error ?? `HTTP ${res.status}`, body?.retryable ?? res.status >= 500, body?.retryAfterMs)
    }
    return body
  }

  /** First sync, or replace the Notion bullet if an earlier version already synced. */
  private async sync(captureId: ID) {
    if (syncService.state.records.get(captureId)) await syncService.resync(captureId)
    else await syncService.enqueue(captureId)
  }
}

export const momentQueue = new MomentQueue()
