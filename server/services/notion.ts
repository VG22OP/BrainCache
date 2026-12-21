import { requestContext } from '../context.js'
import { Client, APIResponseError, isNotionClientError } from '@notionhq/client'
import { iconOf } from './knowledge.js'
import { formatTime } from './youtube.js'

export interface NotionSchema {
  titleProp: string
  sourceIdProp: string | null
  capturedProp: string | null
  /** VideosOP metadata properties, when the destination has them. */
  videoUrlProp?: string | null
  channelProp?: string | null
  contentTypeProp?: string | null
  topicsProp?: string | null
  contentTypeOptions?: string[]
  topicsOptions?: string[]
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
  /** The source's own watch URL, used for the VideosOP Video URL property. */
  sourceUrl?: string
  /** VideosOP Content Type. */
  contentType?: string
  /** VideosOP Topics, filtered to the database's options. */
  topics?: string[]
  /** Imported transcript had no timestamps; do not show a time. */
  untimed?: boolean
  /** Passage of a Gemini-generated transcript, not verbatim captions. */
  aiTranscript?: boolean
  /** `ai_key_point` marks generated content so it is never shown as a quote. */
  captureKind?: string
  /** `moment` or `selection`; moments are labelled in Notion. */
  captureMode?: string
  /** A moment saved without a transcript passage. */
  transcriptUnavailable?: boolean
  /** Processed moment: the words behind the point (`text`), nested under it. */
  quote?: string
  /** Where the quote's words come from: real captions, or AI transcription of the clip. */
  quoteSource?: 'captions' | 'ai'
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
  const optional = (name: string, type: string) => (p[name]?.type === type ? name : null)
  const optionsOf = (name: string, type: 'select' | 'multi_select') => {
    const cfg = (
      ds.properties as Record<
        string,
        {
          type: string
          select?: { options: Array<{ name: string }> }
          multi_select?: { options: Array<{ name: string }> }
        }
      >
    )[name]
    const options = type === 'select' ? cfg?.select?.options : cfg?.multi_select?.options
    return (options ?? []).map((o) => o.name)
  }
  return {
    title: plain((ds as unknown as { title?: Array<{ plain_text: string }> }).title) || 'Untitled database',
    meta: {
      titleProp,
      sourceIdProp: match('sourceIdProp'),
      capturedProp: match('capturedProp'),
      videoUrlProp: optional('Video URL', 'url'),
      channelProp: optional('Channel', 'rich_text'),
      contentTypeProp: optional('Content Type', 'select'),
      topicsProp: optional('Topics', 'multi_select'),
      contentTypeOptions: optionsOf('Content Type', 'select'),
      topicsOptions: optionsOf('Topics', 'multi_select'),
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

// user + database + source → that source's page. Saves a query per capture.
const cacheKey = (dataSourceId: string, c: CaptureDTO) => `${requestContext().userId}:${dataSourceId}:${c.sourceId}`
const sourcePages = new Map<string, { id: string; url?: string }>()

async function findSourcePage(client: Client, dataSourceId: string, schema: NotionSchema, c: CaptureDTO) {
  const key = cacheKey(dataSourceId, c)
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
  if (schema.videoUrlProp && (c.sourceUrl || c.videoUrl)) {
    properties[schema.videoUrlProp] = { url: c.sourceUrl ?? c.videoUrl }
  }
  if (schema.channelProp && c.channelName) {
    properties[schema.channelProp] = { rich_text: [{ text: { content: c.channelName } }] }
  }
  if (schema.contentTypeProp && c.contentType) {
    const allowed = schema.contentTypeOptions?.length ? schema.contentTypeOptions : null
    if (!allowed || allowed.includes(c.contentType)) {
      properties[schema.contentTypeProp] = { select: { name: c.contentType } }
    }
  }
  if (schema.topicsProp && c.topics?.length) {
    const allowed = schema.topicsOptions?.length ? schema.topicsOptions : null
    const names = (allowed ? c.topics.filter((t) => allowed.includes(t)) : c.topics).slice(0, 20)
    if (names.length) properties[schema.topicsProp] = { multi_select: names.map((name) => ({ name })) }
  }
  const created = (await client.pages.create({
    parent: { type: 'data_source_id', data_source_id: dataSourceId },
    properties: properties as never,
  })) as { id: string; url?: string }
  const page = { id: created.id, url: created.url }
  sourcePages.set(cacheKey(dataSourceId, c), page)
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
  } else if (c.captureKind === 'ai_summary') {
    rich.unshift({
      type: 'text',
      text: { content: 'AI summary — ' },
      annotations: { italic: true, color: 'gray' },
    })
  } else if (c.captureKind === 'moment' && c.quote) {
    // A processed moment: the point leads; its words follow as a nested bullet.
    rich.unshift({ type: 'text', text: { content: '💡 ' } })
  } else if (c.captureKind === 'moment') {
    rich.unshift({
      type: 'text',
      text: { content: 'Saved moment — ' },
      annotations: { italic: true, color: 'gray' },
    })
  }
  if (c.page != null) {
    rich.push({ type: 'text', text: { content: `  — p. ${c.page}` }, annotations: { italic: true, color: 'gray' } })
  }
  if (c.aiTranscript && !(c.captureKind === 'moment' && c.quote)) {
    // AI transcripts are labelled so a saved passage is never mistaken for
    // verbatim captions; its timestamps are approximate.
    rich.push({
      type: 'text',
      text: { content: '  — AI-generated transcript' },
      annotations: { italic: true, color: 'gray' },
    })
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
  const quote = c.captureKind === 'moment' ? c.quote?.trim() : undefined
  if (!quote || quote === c.text.trim()) {
    return { object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: rich } }
  }
  const label = c.quoteSource === 'ai' ? 'AI-transcribed from the video' : 'from the captions'
  const quoteRich: object[] = [
    ...chunk(`“${quote}”`).map((t) => ({ type: 'text', text: { content: t }, annotations: { italic: true } })),
    { type: 'text', text: { content: `  — ${label}` }, annotations: { italic: true, color: 'gray' } },
  ]
  return {
    object: 'block',
    type: 'bulleted_list_item',
    bulleted_list_item: {
      rich_text: rich,
      children: [{ object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: quoteRich } }],
    },
  }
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

// ---------- YouTube migration: BooksOP -> VideosOP ----------

export interface MigrationSource {
  id: string
  title: string
  url?: string
  channelName?: string
  contentType?: string
  topics?: string[]
}

export interface MigrationInput {
  booksDataSourceId: string
  videosDataSourceId: string
  booksSchema: NotionSchema
  videosSchema: NotionSchema
  sources: MigrationSource[]
  dryRun: boolean
  archiveOld?: boolean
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

async function findPageBySourceId(
  client: Client,
  dataSourceId: string,
  schema: NotionSchema,
  sourceId: string,
) {
  const res = await client.dataSources.query({
    data_source_id: dataSourceId,
    filter: schema.sourceIdProp
      ? { property: schema.sourceIdProp, rich_text: { equals: sourceId } }
      : { property: schema.titleProp, title: { equals: sourceId } },
    page_size: 1,
  })
  return res.results[0] as
    | { id: string; url?: string; properties?: Record<string, unknown> }
    | undefined
}

async function listAllBlocks(client: Client, pageId: string) {
  const out: Array<Record<string, unknown>> = []
  let cursor: string | undefined
  do {
    const res = await client.blocks.children.list({
      block_id: pageId,
      start_cursor: cursor,
      page_size: 100,
    })
    out.push(...(res.results as Array<Record<string, unknown>>))
    cursor = res.has_more ? res.next_cursor ?? undefined : undefined
  } while (cursor)
  return out
}

/** Only the appendable parts of a block; read-only ids and timestamps are dropped. */
function copyableBlock(block: Record<string, unknown>): Record<string, unknown> | null {
  const type = block.type as string
  const payload = block[type] as Record<string, unknown> | undefined
  if (!payload) return null
  if (type === 'divider') return { object: 'block', type: 'divider', divider: {} }
  if (
    type !== 'bulleted_list_item' &&
    type !== 'paragraph' &&
    type !== 'quote' &&
    type !== 'heading_1' &&
    type !== 'heading_2' &&
    type !== 'heading_3'
  ) {
    return null
  }
  const rich = (payload.rich_text as Array<Record<string, unknown>> | undefined) ?? []
  const appendable = rich
    .filter((r) => r.type === 'text' && r.text)
    .map((r) => ({
      type: 'text',
      text: r.text,
      ...(r.annotations ? { annotations: r.annotations } : {}),
    }))
  if (!appendable.length) return null
  return { object: 'block', type, [type]: { rich_text: appendable } }
}

function blockText(block: Record<string, unknown>): string {
  const type = block.type as string
  const payload = block[type] as
    | { rich_text?: Array<{ plain_text?: string; text?: { content?: string } }> }
    | undefined
  return (payload?.rich_text ?? [])
    .map((r) => r.plain_text ?? r.text?.content ?? '')
    .join('')
}

/**
 * Copy YouTube source pages from BooksOP into VideosOP. It never deletes
 * anything; archiving is a separate, verified step. Repeated runs reuse the
 * VideosOP page instead of creating duplicates.
 */
export async function migrateYouTubeEntries(
  client: Client,
  input: MigrationInput,
): Promise<MigrationReport> {
  const pages: MigrationPageReport[] = []
  let archived = 0

  for (const source of input.sources) {
    const oldPage = await findPageBySourceId(
      client,
      input.booksDataSourceId,
      input.booksSchema,
      source.id,
    )
    if (!oldPage) continue

    const oldBlocks = await listAllBlocks(client, oldPage.id)
    const copyable = oldBlocks
      .map((block) => ({ block, payload: copyableBlock(block) }))
      .filter(
        (x): x is { block: Record<string, unknown>; payload: Record<string, unknown> } =>
          !!x.payload,
      )
    const report: MigrationPageReport = {
      sourceId: source.id,
      title: source.title,
      oldPageId: oldPage.id,
      oldPageUrl: oldPage.url,
      blocks: oldBlocks.length,
      copied: 0,
      skipped: oldBlocks.length - copyable.length,
      status: 'would_migrate',
    }

    const newPage = await findPageBySourceId(
      client,
      input.videosDataSourceId,
      input.videosSchema,
      source.id,
    )

    if (newPage) {
      report.newPageId = newPage.id
      report.newPageUrl = newPage.url
      report.status = 'already_migrated'
      if (input.archiveOld && !input.dryRun) {
        const newBlocks = await listAllBlocks(client, newPage.id)
        if (newBlocks.length >= copyable.length) {
          await client.pages.update({ page_id: oldPage.id, archived: true })
          report.status = 'archived'
          archived++
        } else {
          report.status = 'failed'
          report.error = `VideosOP has ${newBlocks.length} blocks; BooksOP has ${copyable.length} copyable blocks.`
        }
      }
      pages.push(report)
      continue
    }

    if (input.dryRun) {
      pages.push(report)
      continue
    }

    try {
      const created = await createSourcePage(client, input.videosDataSourceId, input.videosSchema, {
        id: source.id,
        text: '',
        sourceId: source.id,
        sourceName: source.title,
        sourceType: 'youtube',
        sourceUrl: source.url,
        channelName: source.channelName,
        contentType: source.contentType,
        topics: source.topics,
        createdAt: Date.now(),
      })
      report.newPageId = created.id
      report.newPageUrl = created.url

      // Preserve the source's last-captured date when the old page has one.
      const captured = input.booksSchema.capturedProp
        ? (oldPage.properties?.[input.booksSchema.capturedProp] as
            | { date?: { start?: string } }
            | undefined)
        : undefined
      if (input.videosSchema.capturedProp && captured?.date?.start) {
        await client.pages
          .update({
            page_id: created.id,
            properties: {
              [input.videosSchema.capturedProp]: { date: { start: captured.date.start } },
            } as never,
          })
          .catch((e) => console.warn('Could not copy Last captured:', e instanceof Error ? e.message : e))
      }

      const blockMap: Array<{ oldBlockId: string; newBlockId: string }> = []
      for (let i = 0; i < copyable.length; i += 100) {
        const batch = copyable.slice(i, i + 100)
        const res = await client.blocks.children.append({
          block_id: created.id,
          children: batch.map((x) => x.payload) as never,
        })
        const results = res.results as Array<{ id: string }>
        for (let j = 0; j < results.length; j++) {
          const oldId = copyable[i + j]?.block.id
          if (typeof oldId === 'string') {
            blockMap.push({ oldBlockId: oldId, newBlockId: results[j].id })
          }
        }
      }

      const newBlocks = await listAllBlocks(client, created.id)
      if (newBlocks.length < copyable.length) {
        report.status = 'failed'
        report.error = `Copied ${newBlocks.length} of ${copyable.length} blocks.`
      } else {
        report.status = 'migrated'
        report.copied = copyable.length
        report.blockMap = blockMap
      }
    } catch (e) {
      report.status = 'failed'
      report.error = e instanceof Error ? e.message : String(e)
    }
    pages.push(report)
  }

  return { dryRun: input.dryRun, pages, archived }
}
