import type { Capture, KnowledgeBlock, LibraryShape, ProviderConnection, Source } from '../knowledge/models'

export interface Destination {
  id: string
  title: string
  /** Provider-specific detail shown in the picker, e.g. parent workspace. */
  subtitle?: string
  icon?: string
}

export interface PushResult {
  externalId: string
  externalUrl?: string
  /** Refreshed destination metadata, when the provider had to re-read it. */
  meta?: Record<string, unknown>
  /** External id of the page the capture landed in (its Knowledge Page). */
  containerId?: string
}

export interface MigrationSource {
  id: string
  title: string
  url?: string
  channelName?: string
  contentType?: string
  topics?: string[]
}

export interface MigrationPageReport {
  sourceId: string
  title: string
  oldPageId: string
  oldPageUrl?: string
  newPageId?: string
  newPageUrl?: string
  blocks: number
  copied: number
  skipped: number
  status: 'would_migrate' | 'migrated' | 'already_migrated' | 'archived' | 'failed'
  error?: string
  blockMap?: Array<{ oldBlockId: string; newBlockId: string }>
}

export interface MigrationReport {
  dryRun: boolean
  pages: MigrationPageReport[]
  archived: number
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
    opts: { isRetry: boolean; topics?: string[] },
  ): Promise<PushResult>
  /**
   * Remove the external copy of a capture. Optional: providers that cannot
   * delete keep the copy, and the local database remains the source of truth.
   */
  deleteCapture?(externalId: string): Promise<void>
  /** Optional one-off migration between two destinations (Notion today). */
  migrateYouTube?(input: {
    booksDataSourceId: string
    videosDataSourceId: string
    booksSchema: Record<string, unknown>
    videosSchema: Record<string, unknown>
    sources: MigrationSource[]
    dryRun: boolean
    archiveOld?: boolean
  }): Promise<MigrationReport>
}

/** A page as the provider reports it, before it's cached as a KnowledgePage. */
export interface RemotePage {  externalId: string
  title: string
  icon?: string
  url?: string
  editedAt: number
  archived: boolean
  group: string | null
  parentExternalId: string | null
  linkedSourceId?: string
}

/**
 * Optional read capability: lets a provider back the Knowledge Library
 * sidebar and page reader. The UI checks for it with `isKnowledgeReader`.
 */
export interface KnowledgeReader {
  describeLibrary(libraryId: string): Promise<LibraryShape>
  listPages(
    libraryId: string,
    opts: { editedAfter?: number; cursor?: string; groupProp?: string; parentProp?: string; sourceIdProp?: string },
  ): Promise<{ pages: RemotePage[]; nextCursor?: string }>
  listChildren(pageExternalId: string): Promise<RemotePage[]>
  getPage(pageExternalId: string): Promise<{ page: RemotePage; blocks: KnowledgeBlock[]; truncated: boolean }>
  getBlockChildren(blockId: string): Promise<KnowledgeBlock[]>
  renamePage(pageExternalId: string, title: string): Promise<void>
  /** Move to the provider's trash (restorable there). */
  trashPage(pageExternalId: string): Promise<void>
}

export function isKnowledgeReader(p: object): p is KnowledgeReader {
  return typeof (p as Partial<KnowledgeReader>).listPages === 'function'
}
