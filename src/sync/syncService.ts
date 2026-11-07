import { reactive } from 'vue'
import { db } from '../knowledge/db'
import type { Capture, ID, ProviderConnection, SyncRecord } from '../knowledge/models'
import { ProviderError, type ExternalKnowledgeProvider, type PushResult } from './provider'

export interface PushedEvent {
  captureId: ID
  sourceId: ID
  providerId: string
  result: PushResult
}
import { notionProvider } from './providers/notion/NotionProvider'

const MIN_REQUEST_INTERVAL_MS = 350 // Notion allows ~3 req/s on average
const MAX_BACKOFF_MS = 5 * 60_000
const MAX_AUTO_ATTEMPTS = 8

const providers: ExternalKnowledgeProvider[] = [notionProvider]

function isProcessing(c: Capture | undefined) {
  return c?.processing?.status === 'pending' || c?.processing?.status === 'running'
}

export function getProvider(id: string) {
  const p = providers.find((x) => x.id === id)
  if (!p) throw new Error(`Unknown provider ${id}`)
  return p
}

/**
 * Background sync from the internal knowledge DB to external providers.
 * A persistent outbox (syncRecords) survives reloads; one worker drains it
 * with pacing and exponential backoff. Captures never wait on it.
 */
class SyncService {
  /** Reactive views for the UI. */
  readonly state = reactive({
    connections: new Map<string, ProviderConnection>(),
    records: new Map<ID, SyncRecord>(), // by captureId (single provider for now)
    serverReachable: true,
    reconnectNeeded: new Set<string>(),
  })

  private running = false
  private wakeTimer: number | undefined
  private lastRequestAt = 0
  private pushedListeners: ((e: PushedEvent) => void)[] = []
  /** Captures deleted while their push was in flight; clean up the external copy after it lands. */
  private deleted = new Set<ID>()

  /** Notified after each successful push, e.g. to link captures to the page they landed in. */
  onPushed(fn: (e: PushedEvent) => void) {
    this.pushedListeners.push(fn)
  }

  async init() {
    // Cached connection metadata makes the app usable immediately, with no network wait.
    for (const c of await db.connections.toArray()) this.state.connections.set(c.providerId, c)
    // An interrupted request left records in 'syncing'; pushes are idempotent, so retry them.
    const stuck = await db.syncRecords.where('status').equals('syncing').toArray()
    for (const r of stuck) await db.syncRecords.put({ ...r, status: 'pending', updatedAt: Date.now() })
    for (const r of await db.syncRecords.toArray()) this.state.records.set(r.captureId, r)

    window.addEventListener('online', () => this.kick())
    this.verifyConnections()
    this.kick()
  }

  /** Confirm cached connections with the server in the background. */
  private async verifyConnections() {
    for (const [id] of this.state.connections) {
      try {
        const s = await getProvider(id).status()
        this.state.serverReachable = true
        if (s) this.state.reconnectNeeded.delete(id)
        else this.state.reconnectNeeded.add(id)
      } catch {
        this.state.serverReachable = false
      }
    }
  }

  isReady(providerId: string) {
    const c = this.state.connections.get(providerId)
    if (!c || this.state.reconnectNeeded.has(providerId)) return false
    return !!c.destination || !!c.destinations?.youtube
  }

  async saveConnection(input: ProviderConnection) {
    // Plain JSON copy: callers may pass pieces of reactive state, which IndexedDB can't clone.
    const conn = JSON.parse(JSON.stringify(input)) as ProviderConnection
    this.state.connections.set(conn.providerId, conn)
    this.state.reconnectNeeded.delete(conn.providerId)
    await db.connections.put(conn)
    this.kick()
  }

  async removeConnection(providerId: string) {
    this.state.connections.delete(providerId)
    await db.connections.delete(providerId)
  }

  async enqueue(captureId: ID) {
    // A stored moment syncs once its window is processed; the moment queue enqueues it then.
    if (isProcessing(await db.captures.get(captureId))) return
    for (const [providerId, conn] of this.state.connections) {
      if (!conn.destination && !conn.destinations?.youtube) continue
      const rec: SyncRecord = {
        id: `${providerId}:${captureId}`,
        captureId,
        providerId,
        status: 'pending',
        attempts: 0,
        nextAttemptAt: Date.now(),
        updatedAt: Date.now(),
      }
      this.state.records.set(captureId, rec)
      await db.syncRecords.put(rec)
    }
    this.kick()
  }

  /** Queue captures made before a provider was connected. */
  async enqueueUnsynced() {
    const all = await db.captures.toArray()
    let n = 0
    for (const c of all) {
      if (this.state.records.has(c.id)) continue
      await this.enqueue(c.id)
      n++
    }
    return n
  }

  async retry(captureId: ID) {
    const r = this.state.records.get(captureId)
    if (!r || r.status === 'synced' || r.status === 'syncing') return
    await this.update(r, { status: 'pending', nextAttemptAt: Date.now(), lastError: undefined, attempts: Math.min(r.attempts, 1) })
    this.kick()
  }

  /**
   * Re-push an edited capture. The old external block is removed first, so the
   * page keeps one bullet per capture instead of accumulating versions.
   */
  async resync(captureId: ID) {
    const rec = this.state.records.get(captureId)
    if (rec?.status === 'synced' && rec.externalId) {
      try {
        await getProvider(rec.providerId).deleteCapture?.(rec.externalId)
      } catch (e) {
        console.error('Could not remove the old external capture', e)
      }
    }
    if (rec) {
      await db.syncRecords.delete(rec.id)
      this.state.records.delete(captureId)
    }
    this.deleted.delete(captureId)
    await this.enqueue(captureId)
  }

  /** Point a synced capture at its new external block after a migration. */
  async updateExternal(captureId: ID, externalId: string, externalUrl?: string) {
    const r = this.state.records.get(captureId)
    if (!r) return
    await this.update(r, { externalId, externalUrl })
  }

  async retryAllFailed() {
    for (const r of this.state.records.values()) if (r.status === 'failed') await this.retry(r.captureId)
  }

  /**
   * Forget a capture's outbox entry and, when it was already synced, remove
   * its external copy. The local capture itself is deleted by the workspace.
   */
  async removeCapture(captureId: ID): Promise<string | null> {
    this.deleted.add(captureId)
    const rec = this.state.records.get(captureId)
    this.state.records.delete(captureId)
    if (!rec) return null
    await db.syncRecords.delete(rec.id)
    if (rec.status !== 'synced' || !rec.externalId) return null
    const provider = getProvider(rec.providerId)
    if (!provider.deleteCapture) {
      return `The local capture was deleted, but ${provider.label} does not support removing its copy.`
    }
    try {
      await provider.deleteCapture(rec.externalId)
      return null
    } catch (e) {
      console.error('Could not delete the external capture', e)
      return `The local capture was deleted, but ${provider.label} could not remove its copy.`
    }
  }

  private async update(r: SyncRecord, patch: Partial<SyncRecord>) {
    const next = { ...r, ...patch, updatedAt: Date.now() }
    this.state.records.set(next.captureId, next)
    await db.syncRecords.put(next)
    return next
  }

  kick() {
    clearTimeout(this.wakeTimer)
    if (!this.running) void this.run()
  }

  private async run() {
    this.running = true
    try {
      for (;;) {
        const due = await db.syncRecords
          .where('status')
          .equals('pending')
          .filter((r) => r.nextAttemptAt <= Date.now() && this.isReady(r.providerId))
          .sortBy('nextAttemptAt')
        if (!due.length) break
        for (const r of due) {
          if (!navigator.onLine) return
          const wait = this.lastRequestAt + MIN_REQUEST_INTERVAL_MS - Date.now()
          if (wait > 0) await new Promise((res) => setTimeout(res, wait))
          this.lastRequestAt = Date.now()
          await this.process(r)
        }
      }
    } finally {
      this.running = false
      this.scheduleNext()
    }
  }

  private async scheduleNext() {
    const next = await db.syncRecords.where('status').equals('pending').sortBy('nextAttemptAt')
    const first = next.find((r) => this.isReady(r.providerId))
    if (!first) return
    const delay = Math.max(0, first.nextAttemptAt - Date.now())
    clearTimeout(this.wakeTimer)
    this.wakeTimer = window.setTimeout(() => this.kick(), delay)
  }

  private async process(rec: SyncRecord) {
    const capture = await db.captures.get(rec.captureId)
    if (!capture) {
      await db.syncRecords.delete(rec.id)
      this.state.records.delete(rec.captureId)
      return
    }
    if (isProcessing(capture)) {
      // Queued before processing started (e.g. by an older build): drop it; the moment queue re-enqueues.
      await db.syncRecords.delete(rec.id)
      this.state.records.delete(rec.captureId)
      return
    }
    const conn = this.state.connections.get(rec.providerId)!
    const source = await db.sources.get(capture.sourceId)
    const links = await db.captureTopics.where('captureId').equals(capture.id).toArray()
    const topicRows = links.length ? await db.topics.bulkGet(links.map((l) => l.topicId)) : []
    const topics = topicRows.filter((t) => !!t).map((t) => t!.name)
    let r = await this.update(rec, { status: 'syncing' })
    try {
      const res = await getProvider(rec.providerId).pushCapture(capture, source, conn, {
        isRetry: r.attempts > 0,
        topics,
      })
      this.state.serverReachable = true
      if (this.deleted.has(rec.captureId)) {
        try {
          await getProvider(rec.providerId).deleteCapture?.(res.externalId)
        } catch (e) {
          console.error('Could not delete the external capture', e)
        }
        await db.syncRecords.delete(rec.id)
        this.state.records.delete(rec.captureId)
        return
      }
      if (res.meta && conn.destination) {
        await this.saveConnection({ ...conn, destination: { ...conn.destination, meta: res.meta }, cachedAt: Date.now() })
      }
      await this.update(r, {
        status: 'synced',
        externalId: res.externalId,
        externalUrl: res.externalUrl,
        attempts: r.attempts + 1,
        lastError: undefined,
      })
      for (const fn of this.pushedListeners) {
        try {
          fn({ captureId: capture.id, sourceId: capture.sourceId, providerId: rec.providerId, result: res })
        } catch (err) {
          console.error('onPushed listener failed', err)
        }
      }
    } catch (e) {
      const err = e instanceof ProviderError ? e : new ProviderError(String(e), true)
      const attempts = r.attempts + 1
      if (err.code === 'unauthorized') this.state.reconnectNeeded.add(rec.providerId)
      if (err.code === 'unreachable') this.state.serverReachable = false
      const giveUp = !err.retryable || attempts >= MAX_AUTO_ATTEMPTS
      const backoff = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (attempts - 1)) * (0.75 + Math.random() * 0.5)
      r = await this.update(r, {
        status: giveUp ? 'failed' : 'pending',
        attempts,
        lastError: err.message,
        nextAttemptAt: Date.now() + (err.retryAfterMs ?? backoff),
      })
    }
  }
}

export const syncService = new SyncService()
