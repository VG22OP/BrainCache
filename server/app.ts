import { Hono, type MiddlewareHandler } from 'hono'
import type { Client } from '@notionhq/client'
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
} from './notion.js'
import { describeLibrary, getBlockChildren, getPageContent, listChildPages, listLibraryPages, renamePage, trashPage } from './knowledge.js'
import { fetchYouTubeInfo, YouTubeError, type TranscriptSegment } from './youtube.js'
import { summarizeTranscript, SummaryError, summaryConfigured } from './ai.js'
import { analyzeVideo, generateAiTranscript, geminiConfigured } from './gemini.js'
import { MomentError, processMoment } from './moments.js'
import { describeAiSettings, loadAiSettings, saveAiSettings, testGemini, testText, type AiSettingsPatch } from './aiSettings.js'
import { extractiveSummary, type ExtractiveParagraph } from './extractive.js'
import { reflectOnVideo, type ReflectionInput } from './reflect.js'
import { getJson, type Store } from './store.js'

/**
 * The BrainCache API. It holds the Notion secret and AI keys and talks to
 * APIs browsers can't call directly. It stores no knowledge.
 *
 * Runs two ways: under Node for local dev (server/index.ts) and as a
 * Cloudflare Worker (server/worker.ts). Each passes in its own store and its
 * own access check.
 */

const NOTION_KEY = 'notion'

export interface AppOptions {
  store: Store
  /** Runs before every route: who may call the API at all. */
  guard: MiddlewareHandler
}

export function createApp({ store, guard }: AppOptions) {
  // Cached per process / Worker instance, rebuilt when the stored secret changes.
  let notion: { client: Client; accountName: string; token: string } | null = null

  async function loadNotion() {
    const saved = await getJson<{ token: string; accountName: string }>(store, NOTION_KEY)
    if (!saved?.token) notion = null
    else if (notion?.token !== saved.token) {
      notion = { client: makeClient(saved.token), accountName: saved.accountName, token: saved.token }
    }
  }

  function requireNotion() {
    if (!notion) throw new SyncError('Notion is not connected', 401, false, 'unauthorized')
    return notion.client
  }

  const app = new Hono()

  app.use('*', guard)

  // Only JSON bodies for writes: forces a CORS preflight that other sites can't pass.
  app.use('*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'DELETE' && !c.req.header('content-type')?.includes('application/json')) {
      return c.json({ error: 'JSON required' }, 415)
    }
    // Reload secrets each request: on Cloudflare another instance may have changed them.
    await Promise.all([loadNotion(), loadAiSettings(store)])
    await next()
  })

  app.onError((e, c) => {
    if (e instanceof YouTubeError) {
      return c.json({ error: e.message, code: e.code, retryable: e.status >= 500 }, e.status as 400)
    }
    if (e instanceof SummaryError) {
      return c.json({ error: e.message, code: e.code, retryable: e.status >= 500 }, e.status as 400)
    }
    if (e instanceof MomentError) {
      return c.json({ error: e.message, code: e.code, retryable: e.retryable, retryAfterMs: e.retryAfterMs }, e.status as 400)
    }
    const err = toSyncError(e)
    if (err.status >= 500) console.error(e)
    return c.json(
      { error: err.message, code: err.code, retryable: err.retryable, retryAfterMs: err.retryAfterMs },
      err.status as 400,
    )
  })

  app.get('/api/notion/connection', (c) => c.json({ connected: !!notion, accountName: notion?.accountName }))

  app.post('/api/notion/connection', async (c) => {
    const { token } = await c.req.json<{ token?: string }>()
    if (!token) throw new SyncError('Missing integration secret', 400, false)
    const client = makeClient(token)
    const accountName = await whoAmI(client) // validates the secret
    await store.put(NOTION_KEY, JSON.stringify({ token, accountName }))
    notion = { client, accountName, token }
    return c.json({ accountName })
  })

  app.delete('/api/notion/connection', async (c) => {
    notion = null
    await store.delete(NOTION_KEY)
    return c.json({ ok: true })
  })

  app.get('/api/notion/destinations', async (c) => {
    const results = await listDataSources(requireNotion(), c.req.query('q') ?? '')
    return c.json({ results })
  })

  app.post('/api/notion/destinations/:id/prepare', async (c) => {
    return c.json(await prepareDataSource(requireNotion(), c.req.param('id')))
  })

  // ---------- Knowledge Library (read side) ----------

  app.get('/api/notion/libraries/:id/shape', async (c) => {
    return c.json(await describeLibrary(requireNotion(), c.req.param('id')))
  })

  app.get('/api/notion/libraries/:id/pages', async (c) => {
    const q = c.req.query()
    const editedAfter = Number(q.editedAfter)
    return c.json(
      await listLibraryPages(requireNotion(), c.req.param('id'), {
        editedAfter: Number.isFinite(editedAfter) && editedAfter > 0 ? editedAfter : undefined,
        cursor: q.cursor || undefined,
        groupProp: q.groupProp || undefined,
        parentProp: q.parentProp || undefined,
        sourceIdProp: q.sourceIdProp || undefined,
      }),
    )
  })

  app.get('/api/notion/pages/:id/children', async (c) => {
    return c.json({ results: await listChildPages(requireNotion(), c.req.param('id')) })
  })

  app.get('/api/notion/pages/:id', async (c) => {
    return c.json(await getPageContent(requireNotion(), c.req.param('id')))
  })

  app.patch('/api/notion/pages/:id', async (c) => {
    const { title } = await c.req.json<{ title?: string }>()
    const t = title?.trim()
    if (!t) throw new SyncError('Title can’t be empty', 400, false)
    await renamePage(requireNotion(), c.req.param('id'), t.slice(0, 2000))
    return c.json({ ok: true })
  })

  // Moves the page to Notion's trash; it can be restored there for 30 days.
  app.delete('/api/notion/pages/:id', async (c) => {
    await trashPage(requireNotion(), c.req.param('id'))
    return c.json({ ok: true })
  })

  app.get('/api/notion/blocks/:id/children', async (c) => {
    return c.json({ results: await getBlockChildren(requireNotion(), c.req.param('id')) })
  })

  // ---------- Capture sync (write side) ----------

  app.post('/api/notion/captures', async (c) => {
    const client = requireNotion()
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
    const client = requireNotion()
    await client.blocks.delete({ block_id: c.req.param('blockId') })
    return c.json({ ok: true })
  })

  // ---------- Notion migration ----------
  // Copy YouTube pages from BooksOP into VideosOP. Dry run first; archiving is
  // a separate, verified step and never deletes anything.

  app.post('/api/notion/migrate/youtube', async (c) => {
    const client = requireNotion()
    const body = await c.req.json<MigrationInput>()
    return c.json(await migrateYouTubeEntries(client, body))
  })

  // ---------- YouTube transcripts ----------

  app.get('/api/youtube/:videoId', async (c) => {
    return c.json(await fetchYouTubeInfo(c.req.param('videoId'), { language: c.req.query('lang') || undefined }))
  })

  // Generate a timestamped transcript with Gemini, for videos whose original
  // captions are blocked or absent. The client calls this automatically after a
  // blocked/no_captions result; manual import remains the fallback. Without a
  // Gemini key this answers 503 gemini_not_configured and the client shows the
  // manual fallback instead.
  app.post('/api/youtube/:videoId/transcript', async (c) => {
    const body = await c.req.json<{ url?: string; title?: string; duration?: number }>()
    const videoId = c.req.param('videoId')
    return c.json(
      await generateAiTranscript({
        videoId,
        url: body.url ?? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
        title: body.title,
        duration: body.duration,
      }),
    )
  })

  // ---------- AI keys (Settings → AI); keys stay on this server ----------

  app.get('/api/ai/settings', (c) => c.json(describeAiSettings()))

  app.put('/api/ai/settings', async (c) => {
    await saveAiSettings(store, await c.req.json<AiSettingsPatch>())
    return c.json(describeAiSettings())
  })

  app.post('/api/ai/test', async (c) => {
    const body = await c.req.json<{ provider: 'gemini' | 'text'; apiKey?: string; model?: string; baseUrl?: string }>()
    const key = body.apiKey?.trim() || undefined
    return c.json(
      body.provider === 'gemini'
        ? await testGemini(key, body.model?.trim() || undefined)
        : await testText(key, body.baseUrl?.trim() || undefined, body.model?.trim() || undefined),
    )
  })

  // Store moment: the point made in the seconds before the tap (see moments.ts).
  app.post('/api/youtube/:videoId/moment', async (c) => {
    const body = await c.req.json<{ title?: string; start: number; end: number; transcript?: string }>()
    return c.json(await processMoment({ videoId: c.req.param('videoId'), ...body }))
  })

  app.post('/api/youtube/:videoId/summary', async (c) => {
    const body = await c.req.json<{
      url?: string
      title?: string
      duration?: number
      untimed?: boolean
      segments?: TranscriptSegment[]
      paragraphs?: ExtractiveParagraph[]
    }>()
    const videoId = c.req.param('videoId')
    if (geminiConfigured()) {
      return c.json(
        await analyzeVideo({
          videoId,
          url: body.url ?? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
          title: body.title,
          duration: body.duration,
        }),
      )
    }
    if (summaryConfigured()) {
      return c.json(
        await summarizeTranscript({
          videoId,
          title: body.title,
          segments: body.segments ?? [],
          untimed: body.untimed,
        }),
      )
    }
    // No AI key: return a grounded extractive summary rather than an error.
    return c.json(
      extractiveSummary({
        videoId,
        title: body.title,
        segments: body.segments ?? [],
        paragraphs: body.paragraphs,
        untimed: body.untimed,
      }),
    )
  })

  // ---------- Reflection ----------
  // The browser sends a bounded set of the user's own captures and thoughts.
  // The server returns one connection and one question; it stores nothing.

  app.post('/api/reflect', async (c) => {
    const body = await c.req.json<ReflectionInput>()
    return c.json(await reflectOnVideo(body))
  })

  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404))

  return app
}
