import { createApp } from './app.js'
import { handleLogin, handleLogout, hasSession } from './auth.js'
import type { Store } from './store.js'

/**
 * Cloudflare Worker entry (npm run deploy). One Worker serves both the built
 * web app (dist/, via the ASSETS binding) and /api. Everything except /login
 * needs a session from signing in with APP_PASSWORD (a Worker secret).
 * Secrets live in Workers KV; AI keys can also be set as Worker secrets.
 */

// Just the parts of the Workers runtime types used here, so the server's Node
// typings don't have to be mixed with @cloudflare/workers-types.
interface KVNamespace {
  get(key: string): Promise<string | null>
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
}
interface Fetcher {
  fetch(req: Request): Promise<Response>
}

export interface Env {
  ASSETS: Fetcher
  BRAINCACHE_KV: KVNamespace
  APP_PASSWORD?: string
}

let app: ReturnType<typeof createApp> | null = null

function getApp(env: Env) {
  if (!app) {
    const kv = env.BRAINCACHE_KV
    const store: Store = {
      get: (key) => kv.get(key),
      put: (key, value) => kv.put(key, value),
      delete: (key) => kv.delete(key),
    }
    // Sign-in is checked in fetch() below, before any route runs.
    app = createApp({ store, guard: async (_c, next) => next() })
  }
  return app
}

const json = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

export default {
  async fetch(req: Request, env: Env, ctx: unknown): Promise<Response> {
    const password = env.APP_PASSWORD?.trim()
    // Fail closed: without a password set, nobody gets in.
    if (!password) return json(500, 'APP_PASSWORD is not set. Run: npx wrangler secret put APP_PASSWORD')

    const { pathname } = new URL(req.url)
    if (pathname === '/login') return handleLogin(req, password, env.BRAINCACHE_KV)
    if (pathname === '/logout') return handleLogout(req)

    const isApi = pathname === '/api' || pathname.startsWith('/api/')
    if (!(await hasSession(req, password))) {
      return isApi ? json(401, 'Sign in again.') : Response.redirect(new URL('/login', req.url).toString(), 303)
    }
    if (isApi) return getApp(env).fetch(req, env, ctx as never)
    return env.ASSETS.fetch(req)
  },
}
