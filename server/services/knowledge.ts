import type { Client } from '@notionhq/client'

/**
 * Read side of the Notion integration: library shape, page listing, child
 * pages and page content, converted to the app's provider-neutral shapes
 * (mirrors KnowledgeBlock / RichSpan in src/knowledge/models.ts).
 */

export interface RichSpan {
  text: string
  bold?: boolean
  italic?: boolean
  strike?: boolean
  underline?: boolean
  code?: boolean
  href?: string
}

export interface KnowledgeBlock {
  id: string
  type: string
  text?: RichSpan[]
  checked?: boolean
  language?: string
  icon?: string
  url?: string
  title?: string
  pageId?: string
  hasChildren?: boolean
  children?: KnowledgeBlock[]
}

export interface RemotePage {
  externalId: string
  title: string
  icon?: string
  url?: string
  editedAt: number
  archived: boolean
  group: string | null
  parentExternalId: string | null
  linkedSourceId?: string
}

type NotionRich = {
  plain_text: string
  href?: string | null
  annotations?: { bold?: boolean; italic?: boolean; strikethrough?: boolean; underline?: boolean; code?: boolean }
}
type NotionIcon = { type: 'emoji'; emoji: string } | { type: 'external'; external: { url: string } } | { type: 'file'; file: { url: string } } | null | undefined

export function iconOf(icon: NotionIcon): string | undefined {
  if (!icon) return undefined
  if (icon.type === 'emoji') return icon.emoji
  if (icon.type === 'external') return icon.external.url
  if (icon.type === 'file') return icon.file.url
  return undefined
}

const plain = (rt: NotionRich[] | undefined) => (rt ?? []).map((t) => t.plain_text).join('')

function spans(rt: NotionRich[] | undefined): RichSpan[] {
  return (rt ?? []).map((t) => {
    const a = t.annotations ?? {}
    const s: RichSpan = { text: t.plain_text }
    if (a.bold) s.bold = true
    if (a.italic) s.italic = true
    if (a.strikethrough) s.strike = true
    if (a.underline) s.underline = true
    if (a.code) s.code = true
    if (t.href) s.href = t.href
    return s
  })
}

// ---------- Library shape ----------

const GROUPABLE = new Set(['select', 'multi_select', 'status'])

export async function describeLibrary(client: Client, dataSourceId: string) {
  const ds = (await client.dataSources.retrieve({ data_source_id: dataSourceId })) as unknown as {
    properties: Record<string, { type: string; relation?: { data_source_id?: string; database_id?: string } }>
  }
  const groupCandidates: { name: string; type: string }[] = []
  let parentProp: string | null = null
  const self = dataSourceId.replace(/-/g, '')
  for (const [name, p] of Object.entries(ds.properties)) {
    if (GROUPABLE.has(p.type)) groupCandidates.push({ name, type: p.type })
    // Notion's sub-items feature is a relation to the same data source ("Parent item").
    if (p.type === 'relation' && p.relation?.data_source_id?.replace(/-/g, '') === self) {
      if (!parentProp || /parent/i.test(name)) parentProp = name
    }
  }
  return { groupCandidates, parentProp }
}

// ---------- Pages ----------

type NotionPage = {
  id: string
  url?: string
  icon?: NotionIcon
  last_edited_time: string
  in_trash?: boolean
  archived?: boolean
  properties: Record<string, NotionProp>
}
type NotionProp = {
  type: string
  title?: NotionRich[]
  rich_text?: NotionRich[]
  select?: { name: string } | null
  status?: { name: string } | null
  multi_select?: { name: string }[]
  relation?: { id: string }[]
}

function pageTitle(p: NotionPage) {
  for (const prop of Object.values(p.properties ?? {})) if (prop.type === 'title') return plain(prop.title) || 'Untitled'
  return 'Untitled'
}

function groupValue(prop: NotionProp | undefined): string | null {
  if (!prop) return null
  if (prop.type === 'select') return prop.select?.name ?? null
  if (prop.type === 'status') return prop.status?.name ?? null
  if (prop.type === 'multi_select') return prop.multi_select?.[0]?.name ?? null
  return null
}

export function toRemotePage(p: NotionPage, opts: { groupProp?: string; parentProp?: string; sourceIdProp?: string }): RemotePage {
  const props = p.properties ?? {}
  const sourceRef = opts.sourceIdProp ? plain(props[opts.sourceIdProp]?.rich_text) : ''
  return {
    externalId: p.id,
    title: pageTitle(p),
    icon: iconOf(p.icon),
    url: p.url,
    editedAt: Date.parse(p.last_edited_time),
    archived: !!(p.in_trash || p.archived),
    group: opts.groupProp ? groupValue(props[opts.groupProp]) : null,
    parentExternalId: opts.parentProp ? (props[opts.parentProp]?.relation?.[0]?.id ?? null) : null,
    ...(sourceRef ? { linkedSourceId: sourceRef } : {}),
  }
}

export async function listLibraryPages(
  client: Client,
  dataSourceId: string,
  opts: { editedAfter?: number; cursor?: string; groupProp?: string; parentProp?: string; sourceIdProp?: string },
) {
  const res = await client.dataSources.query({
    data_source_id: dataSourceId,
    page_size: 100,
    start_cursor: opts.cursor,
    sorts: [{ timestamp: 'last_edited_time', direction: 'descending' }],
    ...(opts.editedAfter
      ? { filter: { timestamp: 'last_edited_time', last_edited_time: { on_or_after: new Date(opts.editedAfter).toISOString() } } }
      : {}),
  } as never)
  const pages = (res.results as unknown as NotionPage[])
    .filter((r) => (r as { object?: string }).object !== 'data_source')
    .map((p) => toRemotePage(p, opts))
  return { pages, nextCursor: res.has_more ? (res.next_cursor ?? undefined) : undefined }
}

/** Child pages inside a page (Notion's page nesting), loaded when a node is expanded. */
export async function listChildPages(client: Client, pageId: string): Promise<RemotePage[]> {
  const out: RemotePage[] = []
  let cursor: string | undefined
  let calls = 0
  do {
    const res = await client.blocks.children.list({ block_id: pageId, start_cursor: cursor, page_size: 100 })
    for (const b of res.results as Array<{ id: string; type?: string; child_page?: { title: string }; last_edited_time?: string; in_trash?: boolean }>) {
      if (b.type !== 'child_page') continue
      out.push({
        externalId: b.id,
        title: b.child_page?.title || 'Untitled',
        url: `https://www.notion.so/${b.id.replace(/-/g, '')}`,
        editedAt: b.last_edited_time ? Date.parse(b.last_edited_time) : 0,
        archived: !!b.in_trash,
        group: null,
        parentExternalId: pageId,
      })
    }
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined
  } while (cursor && ++calls < 5) // child pages are usually near the top; don't walk huge pages
  return out
}

// ---------- Page content ----------

type NotionBlock = { id: string; type: string; has_children?: boolean; [k: string]: unknown }
type RichBody = { rich_text?: NotionRich[]; checked?: boolean; language?: string; icon?: NotionIcon }

const SIMPLE: Record<string, string> = {
  paragraph: 'paragraph',
  heading_1: 'heading1',
  heading_2: 'heading2',
  heading_3: 'heading3',
  bulleted_list_item: 'bulleted',
  numbered_list_item: 'numbered',
  to_do: 'todo',
  quote: 'quote',
  callout: 'callout',
  code: 'code',
  toggle: 'toggle',
}

export function toKnowledgeBlock(b: NotionBlock): KnowledgeBlock {
  const kind = SIMPLE[b.type]
  if (kind) {
    const body = (b[b.type] ?? {}) as RichBody
    const out: KnowledgeBlock = { id: b.id, type: kind, text: spans(body.rich_text) }
    if (kind === 'todo') out.checked = !!body.checked
    if (kind === 'code' && body.language) out.language = body.language
    if (kind === 'callout') out.icon = iconOf(body.icon)
    if (b.has_children) out.hasChildren = true
    return out
  }
  if (b.type === 'divider') return { id: b.id, type: 'divider' }
  if (b.type === 'child_page') {
    return { id: b.id, type: 'childPage', pageId: b.id, title: (b.child_page as { title?: string })?.title || 'Untitled' }
  }
  if (b.type === 'image') {
    const img = b.image as { type: string; external?: { url: string }; file?: { url: string }; caption?: NotionRich[] }
    return { id: b.id, type: 'image', url: img.external?.url ?? img.file?.url, text: spans(img.caption) }
  }
  return { id: b.id, type: 'unsupported', title: b.type.replace(/_/g, ' ') }
}

const MAX_TOP_LEVEL_CALLS = 10 // 1,000 blocks
const MAX_NESTED_FETCHES = 25

async function listBlocks(client: Client, blockId: string, maxCalls: number) {
  const out: NotionBlock[] = []
  let cursor: string | undefined
  let calls = 0
  do {
    const res = await client.blocks.children.list({ block_id: blockId, start_cursor: cursor, page_size: 100 })
    out.push(...(res.results as unknown as NotionBlock[]))
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined
  } while (cursor && ++calls < maxCalls)
  return { blocks: out, truncated: !!cursor }
}

/** Children of one block, for toggles / nested lists opened in the reader. */
export async function getBlockChildren(client: Client, blockId: string) {
  const { blocks } = await listBlocks(client, blockId, 3)
  return blocks.map(toKnowledgeBlock)
}

/**
 * A page's metadata and content. Two levels deep: nested list items and
 * callouts come inline (up to a budget); toggles and deeper levels load when
 * opened, so a page costs a handful of requests, not hundreds.
 */
export async function getPageContent(client: Client, pageId: string) {
  const page = (await client.pages.retrieve({ page_id: pageId })) as unknown as NotionPage
  const meta = toRemotePage(page, {})
  if (meta.archived) return { page: meta, blocks: [] as KnowledgeBlock[], truncated: false }
  const { blocks: raw, truncated } = await listBlocks(client, pageId, MAX_TOP_LEVEL_CALLS)
  const blocks = raw.map(toKnowledgeBlock)
  let budget = MAX_NESTED_FETCHES
  for (const b of blocks) {
    if (!b.hasChildren || b.type === 'toggle' || budget <= 0) continue
    budget--
    b.children = (await listBlocks(client, b.id, 1)).blocks.map(toKnowledgeBlock)
  }
  return { page: meta, blocks, truncated }
}

/** Rename a page: sets whichever property is its title (database rows and plain pages alike). */
export async function renamePage(client: Client, pageId: string, title: string) {
  const page = (await client.pages.retrieve({ page_id: pageId })) as unknown as {
    properties?: Record<string, { type?: string }>
  }
  const key = Object.entries(page.properties ?? {}).find(([, p]) => p.type === 'title')?.[0] ?? 'title'
  await client.pages.update({
    page_id: pageId,
    properties: { [key]: { title: [{ type: 'text', text: { content: title } }] } },
  })
}

/** Move a page to Notion's trash (restorable from Notion for 30 days). */
export async function trashPage(client: Client, pageId: string) {
  await client.pages.update({ page_id: pageId, in_trash: true })
}
