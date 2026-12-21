import { createApp } from '../app.js'
import { authConfig, type AuthConfig, type AuthEnv } from '../auth/config.js'
import { handleAuth } from '../auth/router.js'
import { json } from '../auth/http.js'
import { userStore } from '../storage/userStore.js'
import type { Store } from '../storage/store.js'
import type { Principal } from '../types.js'

/**
 * Cloudflare Worker entry (npm run deploy). One Worker serves the built web
 * app (dist/, via the ASSETS binding) and /api. Everything except sign-in and
 * /healthz needs a session. Per-user data lives in Workers KV.
 */

interface Fetcher {
  fetch(req: Request): Promise<Response>
}

export interface Env extends AuthEnv {
  ASSETS: Fetcher
  BRAINCACHE_KV: Store
}

const principals = new WeakMap<Request, Principal>()
let current: { env: Env; cfg: AuthConfig } | null = null

const api = createApp({
  principalOf: (req) => principals.get(req)!,
  storeFor: (p) => userStore(current!.env.BRAINCACHE_KV, p.id, current!.cfg.dataKey, p.isOwner),
})

function secure(res: Response) {
  const out = new Response(res.body, res)
  out.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains')
  out.headers.set('x-content-type-options', 'nosniff')
  out.headers.set('x-frame-options', 'DENY')
  // Not "no-referrer": the YouTube player refuses embeds that send none.
  out.headers.set('referrer-policy', 'strict-origin-when-cross-origin')
  return out
}

async function route(req: Request, env: Env): Promise<Response> {
  const cfg = authConfig(env)
  const { pathname } = new URL(req.url)
  if (pathname === '/healthz') return json(cfg ? 200 : 503, { ok: !!cfg })
  // Fail closed: a half-configured deployment serves nobody.
  if (!cfg) return json(500, { error: 'Sign-in is not configured. See README → Deploy.' })

  const who = await handleAuth(req, cfg, env.BRAINCACHE_KV)
  if (who instanceof Response) return who
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    // Bindings and config are the same for every request of a deployment.
    current = { env, cfg }
    principals.set(req, who)
    return api.fetch(req)
  }
  return env.ASSETS.fetch(req)
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return secure(await route(req, env))
  },
}
