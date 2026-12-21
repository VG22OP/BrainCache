import { Hono } from 'hono'
import { toSyncError } from './services/notion.js'
import { YouTubeError } from './services/youtube.js'
import { SummaryError } from './services/ai.js'
import { MomentError } from './services/moments.js'
import { loadAiSettings } from './services/aiSettings.js'
import { withRequestContext } from './context.js'
import { notionRoutes } from './routes/notion.js'
import { youtubeRoutes } from './routes/youtube.js'
import { aiRoutes } from './routes/ai.js'
import type { AppEnv, Principal } from './types.js'
import type { Store } from './storage/store.js'

/**
 * The BrainCache API. It holds each user's Notion secret and AI keys and talks
 * to APIs browsers can't call directly. It stores no knowledge.
 *
 * Runtimes (server/runtime/) authenticate the request and say who it is; the
 * routes only ever see that user's store.
 */
export interface AppOptions {
  principalOf: (req: Request) => Principal
  storeFor: (principal: Principal) => Store
}

export function createApp({ principalOf, storeFor }: AppOptions) {
  const app = new Hono<AppEnv>()

  app.use('*', async (c, next) => {
    // Only JSON bodies for writes: forces a CORS preflight that other sites can't pass.
    if (c.req.method !== 'GET' && c.req.method !== 'DELETE' && !c.req.header('content-type')?.includes('application/json')) {
      return c.json({ error: 'JSON required' }, 415)
    }
    const principal = principalOf(c.req.raw)
    const store = storeFor(principal)
    c.set('principal', principal)
    c.set('store', store)
    const ai = await loadAiSettings(store, principal.isOwner)
    await withRequestContext({ userId: principal.id, ai }, next)
    c.header('cache-control', 'no-store')
  })

  app.onError((e, c) => {
    if (e instanceof YouTubeError || e instanceof SummaryError) {
      return c.json({ error: e.message, code: e.code, retryable: e.status >= 500 }, e.status as 400)
    }
    if (e instanceof MomentError) {
      return c.json({ error: e.message, code: e.code, retryable: e.retryable, retryAfterMs: e.retryAfterMs }, e.status as 400)
    }
    const err = toSyncError(e)
    if (err.status >= 500) console.error(e)
    return c.json({ error: err.message, code: err.code, retryable: err.retryable, retryAfterMs: err.retryAfterMs }, err.status as 400)
  })

  app.get('/api/me', (c) => {
    const { id, method, isOwner } = c.get('principal')
    return c.json({ id, method, isOwner })
  })

  notionRoutes(app)
  aiRoutes(app)
  youtubeRoutes(app)

  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404))

  return app
}
