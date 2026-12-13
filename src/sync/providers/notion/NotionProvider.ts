import type { Capture, KnowledgeBlock, LibraryShape, ProviderConnection, Source } from '../../../knowledge/models'
import { youtubeWatchUrl } from '../../../sources/youtube/url'
import {
  ProviderError,
  type Destination,
  type ExternalKnowledgeProvider,
  type KnowledgeReader,
  type MigrationReport,
  type PushResult,
  type RemotePage,
} from '../../provider'

/**
 * Notion provider. Calls go through the local API server, which holds the
 * integration token and talks to Notion; the browser can't call Notion's API
 * directly (no CORS) and must not hold the secret.
 */
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api/notion${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...init?.headers },
    })
  } catch {
    throw new ProviderError('Local server unreachable — is `npm run dev` running?', true, undefined, 'unreachable')
  }
  const body = await res.json().catch(() => null)
  // The dev proxy answers with an empty 5xx when the API server is down.
  if (!body && res.status >= 500) {
    throw new ProviderError('Local server unreachable — is `npm run dev` running?', true, undefined, 'unreachable')
  }
  if (!res.ok) {
    throw new ProviderError(
      body.error ?? `HTTP ${res.status}`,
      body.retryable ?? res.status >= 500,
      body.retryAfterMs,
      body.code,
    )
  }
  return body as T
}

const enc = encodeURIComponent

export const notionProvider: ExternalKnowledgeProvider & KnowledgeReader = {
  id: 'notion',
  label: 'Notion',

  async status() {
    const r = await api<{ connected: boolean; accountName?: string }>('/connection')
    return r.connected ? { accountName: r.accountName ?? 'Notion' } : null
  },

  connect(credentials) {
    return api('/connection', { method: 'POST', body: JSON.stringify({ token: credentials.token }) })
  },

  async disconnect() {
    await api('/connection', { method: 'DELETE' })
  },

  async listDestinations(query) {
    const r = await api<{ results: Destination[] }>(`/destinations?q=${encodeURIComponent(query ?? '')}`)
    return r.results
  },

  prepareDestination(id) {
    return api(`/destinations/${encodeURIComponent(id)}/prepare`, { method: 'POST' })
  },

  pushCapture(capture: Capture, source: Source | undefined, conn: ProviderConnection, opts) {
    // Route by the actual Source type, never by title or text.
    const sourceType = source?.type ?? capture.sourceType
    const destination =
      sourceType === 'youtube'
        ? conn.destinations?.youtube
        : conn.destinations?.pdf ?? conn.destination
    if (!destination) {
      throw new ProviderError(
        sourceType === 'youtube'
          ? 'No Videos destination selected in Notion settings.'
          : 'No Books destination selected in Notion settings.',
        false,
        undefined,
        'no_destination',
      )
    }
    const page = capture.locator.kind === 'pdf' ? capture.locator.page : undefined
    const video = capture.locator.kind === 'youtube' ? capture.locator : undefined
    const ytSource = source?.type === 'youtube' ? source : undefined
    // A chosen Knowledge Page from this provider; otherwise the server uses the source's own row.
    const target = capture.knowledgePageId?.startsWith('notion:') ? capture.knowledgePageId.slice('notion:'.length) : undefined
    return api<PushResult>('/captures', {
      method: 'POST',
      body: JSON.stringify({
        dataSourceId: destination.id,
        schema: destination.meta,
        checkExisting: opts.isRetry,
        targetPageId: target,
        capture: {
          id: capture.id,
          text: capture.text,
          sourceId: capture.sourceId,
          sourceName: source?.name ?? capture.sourceName,
          sourceType,
          page,
          ...(capture.captureKind ? { captureKind: capture.captureKind } : {}),
          ...(capture.captureMode ? { captureMode: capture.captureMode } : {}),
          ...(capture.transcriptUnavailable ? { transcriptUnavailable: true } : {}),
          // A processed moment: the point is `text`, the words behind it go nested.
          ...(capture.captureKind === 'moment' && capture.processing?.status === 'done' && capture.originalText
            ? { quote: capture.originalText, quoteSource: video?.aiTranscript ? 'ai' : 'captions' }
            : {}),
          ...(video
            ? {
                videoTitle: ytSource?.title ?? ytSource?.name,
                channelName: ytSource?.channelName,
                timestamp: video.untimed ? undefined : video.startTime,
                untimed: video.untimed,
                videoUrl: video.untimed ? undefined : youtubeWatchUrl(video.videoId, video.startTime),
                sourceUrl: ytSource?.url,
                contentType: ytSource?.contentType ?? 'Video',
                ...(video.aiTranscript ? { aiTranscript: true } : {}),
                ...(opts.topics?.length ? { topics: opts.topics } : {}),
              }
            : {}),
          createdAt: capture.createdAt,
        },
      }),
    })
  },

  async deleteCapture(externalId) {
    await api(`/captures/${enc(externalId)}`, { method: 'DELETE' })
  },

  migrateYouTube(input) {
    return api<MigrationReport>('/migrate/youtube', {
      method: 'POST',
      body: JSON.stringify(input),
    })
  },

  // ---------- KnowledgeReader ----------

  describeLibrary(libraryId) {
    return api<LibraryShape>(`/libraries/${enc(libraryId)}/shape`)
  },

  listPages(libraryId, opts) {
    const q = new URLSearchParams()
    if (opts.editedAfter) q.set('editedAfter', String(opts.editedAfter))
    if (opts.cursor) q.set('cursor', opts.cursor)
    if (opts.groupProp) q.set('groupProp', opts.groupProp)
    if (opts.parentProp) q.set('parentProp', opts.parentProp)
    if (opts.sourceIdProp) q.set('sourceIdProp', opts.sourceIdProp)
    return api<{ pages: RemotePage[]; nextCursor?: string }>(`/libraries/${enc(libraryId)}/pages?${q}`)
  },

  async listChildren(pageExternalId) {
    return (await api<{ results: RemotePage[] }>(`/pages/${enc(pageExternalId)}/children`)).results
  },

  getPage(pageExternalId) {
    return api<{ page: RemotePage; blocks: KnowledgeBlock[]; truncated: boolean }>(`/pages/${enc(pageExternalId)}`)
  },

  async getBlockChildren(blockId) {
    return (await api<{ results: KnowledgeBlock[] }>(`/blocks/${enc(blockId)}/children`)).results
  },

  async renamePage(pageExternalId, title) {
    await api(`/pages/${enc(pageExternalId)}`, { method: 'PATCH', body: JSON.stringify({ title }) })
  },

  async trashPage(pageExternalId) {
    await api(`/pages/${enc(pageExternalId)}`, { method: 'DELETE' })
  },
}
