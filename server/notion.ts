import { Client, APIResponseError, isNotionClientError } from '@notionhq/client'

export interface NotionSchema {
  titleProp: string
  sourceProp: string | null
  pageProp: string | null
  capturedProp: string | null
  captureIdProp: string | null
  [k: string]: unknown
}

export interface CaptureDTO {
  id: string
  text: string
  sourceName: string
  sourceType: string
  page?: number
  createdAt: number
}

/** Error shape the client's outbox understands. */
export class SyncError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
    readonly code?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message)
  }
}

export function toSyncError(e: unknown): SyncError {
  if (e instanceof SyncError) return e
  if (APIResponseError.isAPIResponseError(e)) {
    const headers = e.headers as { get?: (k: string) => string | null } | undefined
    const retryAfter = Number(headers?.get?.('retry-after'))
    switch (e.code) {
      case 'unauthorized':
        return new SyncError('Notion rejected the integration secret. Reconnect Notion.', 401, false, 'unauthorized')
      case 'restricted_resource':
      case 'object_not_found':
        return new SyncError('Database not found. Is it shared with the integration?', 404, false, 'not_found')
      case 'rate_limited':
        return new SyncError('Notion rate limit', 429, true, 'rate_limited', Number.isFinite(retryAfter) ? retryAfter * 1000 : 2000)
      case 'validation_error':
        return new SyncError(`Notion validation error: ${e.message}`, 400, false, 'validation_error')
      default:
        return new SyncError(`Notion error: ${e.message}`, 502, e.status >= 500 || e.status === 409, e.code)
    }
  }
  if (isNotionClientError(e)) return new SyncError(`Notion request failed: ${e.message}`, 504, true, e.code)
  return new SyncError(e instanceof Error ? e.message : String(e), 502, true)
}

export function makeClient(token: string) {
  // The browser-side outbox owns retries and pacing.
  return new Client({ auth: token, retry: false, timeoutMs: 20_000 })
}

export async function whoAmI(client: Client) {
  const me = await client.users.me({})
  const ws = me.type === 'bot' ? me.bot && 'workspace_name' in me.bot ? me.bot.workspace_name : null : null
  return ws ?? me.name ?? 'Notion'
}

const plain = (rt: Array<{ plain_text: string }> | undefined) => (rt ?? []).map((t) => t.plain_text).join('')

export async function listDataSources(client: Client, query: string) {
  const res = await client.search({ query, filter: { property: 'object', value: 'data_source' }, page_size: 50 })
  return res.results.map((r) => {
    const ds = r as unknown as { id: string; title?: Array<{ plain_text: string }>; database_parent?: unknown }
    return { id: ds.id, title: plain(ds.title) || 'Untitled database' }
  })
}

const WANTED = {
  sourceProp: { name: 'Source', type: 'rich_text' },
  pageProp: { name: 'Page', type: 'number' },
  capturedProp: { name: 'Captured', type: 'date' },
  captureIdProp: { name: 'Capture ID', type: 'rich_text' },
} as const

/**
 * Find the title property and make sure our provenance properties exist,
 * adding any that are missing. Returns the schema mapping to cache.
 */
export async function prepareDataSource(client: Client, id: string): Promise<{ title: string; meta: NotionSchema }> {
  let ds = await client.dataSources.retrieve({ data_source_id: id })
  const props = () => ds.properties as Record<string, { type: string }>
  const missing: Record<string, Record<string, object>> = {}
  for (const w of Object.values(WANTED)) {
    if (!props()[w.name]) missing[w.name] = { [w.type]: {} }
  }
  if (Object.keys(missing).length) {
    try {
      // Property configs are a wide union in the SDK types; ours are the simple empty-config forms.
      ds = (await client.dataSources.update({ data_source_id: id, properties: missing as never })) as typeof ds
    } catch (e) {
      // Not fatal: we fall back to the properties that do exist.
      console.warn('Could not add properties to the Notion database:', e instanceof Error ? e.message : e)
    }
  }
  const p = props()
  const titleProp = Object.entries(p).find(([, v]) => v.type === 'title')?.[0]
  if (!titleProp) throw new SyncError('That database has no title property', 400, false, 'validation_error')
  const match = (k: keyof typeof WANTED) => (p[WANTED[k].name]?.type === WANTED[k].type ? WANTED[k].name : null)
  return {
    title: plain((ds as unknown as { title?: Array<{ plain_text: string }> }).title) || 'Untitled database',
    meta: {
      titleProp,
      sourceProp: match('sourceProp'),
      pageProp: match('pageProp'),
      capturedProp: match('capturedProp'),
      captureIdProp: match('captureIdProp'),
    },
  }
}

function chunk(text: string, size = 1900) {
  const out: string[] = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out.length ? out : ['']
}

export async function findExisting(client: Client, dataSourceId: string, schema: NotionSchema, captureId: string) {
  if (!schema.captureIdProp) return null
  const res = await client.dataSources.query({
    data_source_id: dataSourceId,
    filter: { property: schema.captureIdProp, rich_text: { equals: captureId } },
    page_size: 1,
  })
  const page = res.results[0] as { id: string; url?: string } | undefined
  return page ? { externalId: page.id, externalUrl: page.url } : null
}

export async function createCapturePage(client: Client, dataSourceId: string, schema: NotionSchema, c: CaptureDTO) {
  const title = c.text.length > 90 ? `${c.text.slice(0, 87).trimEnd()}…` : c.text
  const properties: Record<string, unknown> = {
    [schema.titleProp]: { title: [{ text: { content: title } }] },
  }
  if (schema.sourceProp) properties[schema.sourceProp] = { rich_text: [{ text: { content: c.sourceName.slice(0, 1900) } }] }
  if (schema.pageProp && c.page != null) properties[schema.pageProp] = { number: c.page }
  if (schema.capturedProp) properties[schema.capturedProp] = { date: { start: new Date(c.createdAt).toISOString() } }
  if (schema.captureIdProp) properties[schema.captureIdProp] = { rich_text: [{ text: { content: c.id } }] }

  const citation = c.page != null ? `${c.sourceName}, p. ${c.page}` : c.sourceName
  const page = await client.pages.create({
    parent: { type: 'data_source_id', data_source_id: dataSourceId },
    properties: properties as never,
    children: [
      { object: 'block', type: 'quote', quote: { rich_text: chunk(c.text).map((t) => ({ type: 'text', text: { content: t } })) } },
      {
        object: 'block',
        type: 'paragraph',
        paragraph: { rich_text: [{ type: 'text', text: { content: `— ${citation}` }, annotations: { italic: true, color: 'gray' } }] },
      },
    ],
  })
  return { externalId: page.id, externalUrl: (page as { url?: string }).url }
}
