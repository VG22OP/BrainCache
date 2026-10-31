import type { Capture, ProviderConnection, Source } from '../../../knowledge/models'
import { ProviderError, type Destination, type ExternalKnowledgeProvider } from '../../provider'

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
  } catch (e) {
    throw new ProviderError('Local server unreachable — is `npm run dev` running?', true)
  }
  const body = await res.json().catch(() => ({}))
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

export const notionProvider: ExternalKnowledgeProvider = {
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
    if (!conn.destination) throw new ProviderError('No Notion destination selected', false, undefined, 'no_destination')
    const page = capture.locator.kind === 'pdf' ? capture.locator.page : undefined
    return api('/captures', {
      method: 'POST',
      body: JSON.stringify({
        dataSourceId: conn.destination.id,
        schema: conn.destination.meta,
        checkExisting: opts.isRetry,
        capture: {
          id: capture.id,
          text: capture.text,
          sourceId: capture.sourceId,
          sourceName: source?.name ?? capture.sourceName,
          sourceType: capture.sourceType,
          page,
          createdAt: capture.createdAt,
        },
      }),
    })
  },
}
