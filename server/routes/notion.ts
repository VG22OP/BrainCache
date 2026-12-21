import type { Context, Hono } from 'hono'
import {
  appendCapture,
  isCurrentSchema,
  listDataSources,
  makeClient,
  migrateYouTubeEntries,
  prepareDataSource,
  SyncError,
  toSyncError,
  whoAmI,
  type CaptureDTO,
  type MigrationInput,
  type NotionSchema,
} from '../services/notion.js'
import { describeLibrary, getBlockChildren, getPageContent, listChildPages, listLibraryPages, renamePage, trashPage } from '../services/knowledge.js'
import type { AppEnv } from '../types.js'
import { getJson } from '../storage/store.js'

const KEY = 'notion'
type Saved = { token: string; accountName: string }

const saved = (c: Context<AppEnv>) => getJson<Saved>(c.get('store'), KEY)

async function requireNotion(c: Context<AppEnv>) {
  const s = await saved(c)
  if (!s?.token) throw new SyncError('Notion is not connected', 401, false, 'unauthorized')
  return makeClient(s.token)
}

export function notionRoutes(app: Hono<AppEnv>) {
  app.get('/api/notion/connection', async (c) => {
    const s = await saved(c)
    return c.json({ connected: !!s?.token, accountName: s?.accountName })
  })

  app.post('/api/notion/connection', async (c) => {
    const { token } = await c.req.json<{ token?: string }>()
    if (!token) throw new SyncError('Missing integration secret', 400, false)
    const accountName = await whoAmI(makeClient(token)) // validates the secret
    await c.get('store').put(KEY, JSON.stringify({ token, accountName }))
    return c.json({ accountName })
  })

  app.delete('/api/notion/connection', async (c) => {
    await c.get('store').delete(KEY)
    return c.json({ ok: true })
  })

  app.get('/api/notion/destinations', async (c) => {
    const results = await listDataSources(await requireNotion(c), c.req.query('q') ?? '')
    return c.json({ results })
  })

  app.post('/api/notion/destinations/:id/prepare', async (c) => {
    return c.json(await prepareDataSource(await requireNotion(c), c.req.param('id')))
  })

  // ---------- Knowledge Library (read side) ----------

  app.get('/api/notion/libraries/:id/shape', async (c) => {
    return c.json(await describeLibrary(await requireNotion(c), c.req.param('id')))
  })

  app.get('/api/notion/libraries/:id/pages', async (c) => {
    const q = c.req.query()
    const editedAfter = Number(q.editedAfter)
    return c.json(
      await listLibraryPages(await requireNotion(c), c.req.param('id'), {
        editedAfter: Number.isFinite(editedAfter) && editedAfter > 0 ? editedAfter : undefined,
        cursor: q.cursor || undefined,
        groupProp: q.groupProp || undefined,
        parentProp: q.parentProp || undefined,
        sourceIdProp: q.sourceIdProp || undefined,
      }),
    )
  })

  app.get('/api/notion/pages/:id/children', async (c) => {
    return c.json({ results: await listChildPages(await requireNotion(c), c.req.param('id')) })
  })

  app.get('/api/notion/pages/:id', async (c) => {
    return c.json(await getPageContent(await requireNotion(c), c.req.param('id')))
  })

  app.patch('/api/notion/pages/:id', async (c) => {
    const { title } = await c.req.json<{ title?: string }>()
    const t = title?.trim()
    if (!t) throw new SyncError('Title can’t be empty', 400, false)
    await renamePage(await requireNotion(c), c.req.param('id'), t.slice(0, 2000))
    return c.json({ ok: true })
  })

  // Moves the page to Notion's trash; it can be restored there for 30 days.
  app.delete('/api/notion/pages/:id', async (c) => {
    await trashPage(await requireNotion(c), c.req.param('id'))
    return c.json({ ok: true })
  })

  app.get('/api/notion/blocks/:id/children', async (c) => {
    return c.json({ results: await getBlockChildren(await requireNotion(c), c.req.param('id')) })
  })

  // ---------- Capture sync (write side) ----------

  app.post('/api/notion/captures', async (c) => {
    const client = await requireNotion(c)
    const body = await c.req.json<{
      dataSourceId: string
      schema: NotionSchema
      checkExisting?: boolean
      targetPageId?: string
      capture: CaptureDTO
    }>()
    let schema = body.schema
    // A schema cached before captures were grouped per source lacks the new properties.
    const stale = !isCurrentSchema(schema)
    if (stale) schema = (await prepareDataSource(client, body.dataSourceId)).meta
    try {
      const res = await appendCapture(client, body.dataSourceId, schema, body.capture, !!body.checkExisting, body.targetPageId)
      return c.json(stale ? { ...res, meta: schema } : res)
    } catch (e) {
      // The database's properties may have been renamed in Notion since we cached them.
      if (toSyncError(e).code !== 'validation_error') throw e
      schema = (await prepareDataSource(client, body.dataSourceId)).meta
      const res = await appendCapture(client, body.dataSourceId, schema, body.capture, true, body.targetPageId)
      return c.json({ ...res, meta: schema })
    }
  })

  app.delete('/api/notion/captures/:blockId', async (c) => {
    const client = await requireNotion(c)
    await client.blocks.delete({ block_id: c.req.param('blockId') })
    return c.json({ ok: true })
  })

  // ---------- Notion migration ----------
  // Copy YouTube pages from BooksOP into VideosOP. Dry run first; archiving is
  // a separate, verified step and never deletes anything.

  app.post('/api/notion/migrate/youtube', async (c) => {
    const client = await requireNotion(c)
    const body = await c.req.json<MigrationInput>()
    return c.json(await migrateYouTubeEntries(client, body))
  })
}
