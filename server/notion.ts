import { Client, APIResponseError, isNotionClientError } from '@notionhq/client'
import { iconOf } from './knowledge.js'
import { formatTime } from './youtube.js'

export interface NotionSchema {
  titleProp: string
  sourceIdProp: string | null
  capturedProp: string | null
  [k: string]: unknown
}

export interface CaptureDTO {
  id: string
  text: string
  sourceId: string
  sourceName: string
  sourceType: string
  page?: number
  /** YouTube captures: where in the video the quote starts, in seconds. */
  timestamp?: number
  videoTitle?: string
  channelName?: string
  /** Watch URL already carrying the timestamp. */
  videoUrl?: string
  /** Imported transcript had no timestamps; do not show a time. */
  untimed?: boolean
  /** `ai_key_point` marks generated content so it is never shown as a quote. */
  captureKind?: string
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
        return new SyncError('Not found in Notion: deleted, or not shared with the integration.', 404, false, 'not_found')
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

// Notion allows ~3 requests/s per integration. Capture sync and library
// refreshes share that budget, so every call goes through one paced queue.
const MIN_GAP_MS = 340
let nextSlot = 0
function paced<T>(run: () => Promise<T>): Promise<T> {
  const now = Date.now()
  const at = Math.max(now, nextSlot)
  nextSlot = at + MIN_GAP_MS
  return at === now ? run() : new Promise((r) => setTimeout(r, at - now)).then(run)
}

export function makeClient(token: string) {
  // The browser-side outbox owns retries; the server owns pacing.
  return new Client({
    auth: token,
    retry: false,
    timeoutMs: 20_000,
    fetch: (url, init) => paced(() => fetch(url as string, init as RequestInit)) as never,
  })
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
    const ds = r as unknown as { id: string; title?: Array<{ plain_text: string }>; icon?: Parameters<typeof iconOf>[0] }
    return { id: ds.id, title: plain(ds.title) || 'Untitled database', icon: iconOf(ds.icon) }
  })
}

// One database row per source (PDF); its captures are bullet points inside it.
const WANTED = {
  sourceIdProp: { name: 'Source ID', type: 'rich_text' },
  capturedProp: { name: 'Last captured', type: 'date' },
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
      sourceIdProp: match('sourceIdProp'),
      capturedProp: match('capturedProp'),
    },
  }
}

/** Schemas cached by older versions (one page per capture) lack these keys. */
export function isCurrentSchema(s: Partial<NotionSchema> | undefined): s is NotionSchema {
  return !!s && typeof s.titleProp === 'string' && 'sourceIdProp' in s
}

function chunk(text: string, size = 1900) {
  const out: string[] = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out.length ? out : ['']
}

const blockLink = (pageUrl: string | undefined, blockId: string) =>
  pageUrl ? `${pageUrl}#${blockId.replace(/-/g, '')}` : undefined

// `${dataSourceId}:${sourceId}` → that source's page. Saves a query per capture.
const sourcePages = new Map<string, { id: string; url?: string }>()

async function findSourcePage(client: Client, dataSourceId: string, schema: NotionSchema, c: CaptureDTO) {
  const key = `${dataSourceId}:${c.sourceId}`
  const cached = sourcePages.get(key)
  if (cached) return cached
  const res = await client.dataSources.query({
    data_source_id: dataSourceId,
    filter: schema.sourceIdProp
      ? { property: schema.sourceIdProp, rich_text: { equals: c.sourceId } }
      : { property: schema.titleProp, title: { equals: c.sourceName.slice(0, 1900) } },
    page_size: 1,
  })
  const hit = res.results[0] as { id: string; url?: string } | undefined
  if (!hit) return null
  const page = { id: hit.id, url: hit.url }
  sourcePages.set(key, page)
  return page
}

async function createSourcePage(client: Client, dataSourceId: string, schema: NotionSchema, c: CaptureDTO) {
  const properties: Record<string, unknown> = {
    [schema.titleProp]: { title: [{ text: { content: c.sourceName.slice(0, 1900) } }] },
  }
  if (schema.sourceIdProp) properties[schema.sourceIdProp] = { rich_text: [{ text: { content: c.sourceId } }] }
  const created = (await client.pages.create({
    parent: { type: 'data_source_id', data_source_id: dataSourceId },
    properties: properties as never,
  })) as { id: string; url?: string }
  const page = { id: created.id, url: created.url }
  sourcePages.set(`${dataSourceId}:${c.sourceId}`, page)
  return page
}

function captureBullet(c: CaptureDTO) {
  const rich: object[] = chunk(c.text).map((t) => ({ type: 'text', text: { content: t } }))
  if (c.captureKind === 'ai_key_point') {
    rich.unshift({
      type: 'text',
      text: { content: 'AI key point — ' },
      annotations: { italic: true, color: 'gray' },
    })
  }
  if (c.page != null) {
    rich.push({ type: 'text', text: { content: `  — p. ${c.page}` }, annotations: { italic: true, color: 'gray' } })
  }
  if (c.untimed) {
    rich.push({ type: 'text', text: { content: '  — no timestamp' }, annotations: { italic: true, color: 'gray' } })
  } else if (c.timestamp != null) {
    // The timestamp links back to the exact moment; the title/channel follow in gray.
    rich.push({
      type: 'text',
      text: { content: `  — ${formatTime(c.timestamp)}`, link: c.videoUrl ? { url: c.videoUrl } : null },
      annotations: { italic: true, color: 'gray' },
    })
    const meta = [c.videoTitle, c.channelName].filter(Boolean).join(' · ')
    if (meta) rich.push({ type: 'text', text: { content: ` · ${meta}` }, annotations: { italic: true, color: 'gray' } })
  }
  return { object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: rich } }
}

/** On a retry the earlier append may have landed without us hearing back; look for the same quote. */
async function findExistingBullet(client: Client, pageId: string, c: CaptureDTO) {
  const head = chunk(c.text)[0]
  let cursor: string | undefined
  do {
    const res = await client.blocks.children.list({ block_id: pageId, start_cursor: cursor, page_size: 100 })
    for (const b of res.results as Array<{ id: string; type?: string; bulleted_list_item?: { rich_text: Array<{ plain_text: string }> } }>) {
      // AI bullets start with a label, so check every run, not just the first.
      const runs = b.bulleted_list_item?.rich_text ?? []
      if (b.type === 'bulleted_list_item' && runs.some((r) => r.plain_text === head)) return b.id
    }
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined
  } while (cursor)
  return null
}

/**
 * Append a capture as a bullet point on its source's page, creating that page
 * the first time anything is captured from the source.
 */
export async function appendCapture(
  client: Client,
  dataSourceId: string,
  schema: NotionSchema,
  c: CaptureDTO,
  checkExisting: boolean,
  targetPageId?: string,
) {
  // A chosen Knowledge Page wins; otherwise the source's own row (found or created).
  let page = targetPageId
    ? { id: targetPageId, url: `https://www.notion.so/${targetPageId.replace(/-/g, '')}` }
    : await findSourcePage(client, dataSourceId, schema, c)
  const isTarget = () => !!targetPageId && page?.id === targetPageId
  if (page && checkExisting) {
    const existing = await findExistingBullet(client, page.id, c).catch((e) => {
      if (toSyncError(e).code === 'not_found') return null // deleted page: handled below
      throw e
    })
    if (existing) return { externalId: existing, externalUrl: blockLink(page.url, existing), containerId: page.id }
  }
  page ??= await createSourcePage(client, dataSourceId, schema, c)
  const append = (pageId: string) =>
    client.blocks.children.append({ block_id: pageId, children: [captureBullet(c)] as never })
  let res
  try {
    res = await append(page.id)
  } catch (e) {
    // The page may have been deleted or archived in Notion since we cached it.
    // The capture isn't lost: it falls back to the source's own row.
    if (toSyncError(e).code !== 'not_found' && !/archived/i.test(String((e as Error).message))) throw e
    sourcePages.delete(`${dataSourceId}:${c.sourceId}`)
    page = (isTarget() ? await findSourcePage(client, dataSourceId, schema, c) : null) ??
      (await createSourcePage(client, dataSourceId, schema, c))
    res = await append(page.id)
  }
  const blockId = res.results[0]?.id ?? page.id
  // "Last captured" only exists on rows of the library database; a chosen child page may not have it.
  if (schema.capturedProp && !isTarget()) {
    await client.pages
      .update({
        page_id: page.id,
        properties: { [schema.capturedProp]: { date: { start: new Date(c.createdAt).toISOString() } } } as never,
      })
      .catch((e) => console.warn('Could not update Last captured:', e instanceof Error ? e.message : e))
  }
  return { externalId: blockId, externalUrl: blockLink(page.url, blockId), containerId: page.id }
}
