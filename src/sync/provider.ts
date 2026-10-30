import type { Capture, ProviderConnection, Source } from '../knowledge/models'

export interface Destination {
  id: string
  title: string
  /** Provider-specific detail shown in the picker, e.g. parent workspace. */
  subtitle?: string
}

export interface PushResult {
  externalId: string
  externalUrl?: string
  /** Refreshed destination metadata, when the provider had to re-read it. */
  meta?: Record<string, unknown>
}

/** Thrown by providers. `retryable` drives the outbox's backoff. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
    readonly code?: string,
  ) {
    super(message)
  }
}

/**
 * Contract for any external knowledge destination (Notion today, Obsidian or
 * a folder of Markdown later). The app's internal database stays the source
 * of truth; providers only receive copies.
 */
export interface ExternalKnowledgeProvider {
  id: string
  label: string
  /** Server-side connection check; returns account info or null. */
  status(): Promise<{ accountName: string } | null>
  connect(credentials: Record<string, string>): Promise<{ accountName: string }>
  disconnect(): Promise<void>
  listDestinations(query?: string): Promise<Destination[]>
  /** Prepare a destination for captures and return metadata worth caching. */
  prepareDestination(destinationId: string): Promise<{ title: string; meta: Record<string, unknown> }>
  /**
   * Create the external copy. On a retry the previous attempt may have
   * succeeded without us hearing back, so providers must check first.
   */
  pushCapture(
    capture: Capture,
    source: Source | undefined,
    conn: ProviderConnection,
    opts: { isRetry: boolean },
  ): Promise<PushResult>
}
