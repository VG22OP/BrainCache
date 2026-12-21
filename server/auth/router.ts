import type { Principal } from '../types.js'
import type { Store } from '../storage/store.js'
import type { AuthConfig } from './config.js'
import { finishGoogle, startGoogle } from './google.js'
import { passwordLogin } from './password.js'
import { loginPage } from './pages.js'
import { authenticate, clearSessionCookie, revokeSessions } from './session.js'
import { json, redirect, sameOrigin } from './http.js'

/**
 * The front door. Answers the sign-in routes itself; for everything else it
 * returns who is asking, or a response turning them away.
 */
export async function handleAuth(req: Request, cfg: AuthConfig, kv: Store): Promise<Response | Principal> {
  const { pathname } = new URL(req.url)
  const post = req.method === 'POST'
  if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) return json(403, { error: 'Cross-site request refused.' })

  if (pathname === '/login') return post ? passwordLogin(req, cfg, kv) : loginPage(cfg)
  if (pathname === '/logout') return redirect('/login', [clearSessionCookie(req)])
  if (pathname === '/auth/google') return startGoogle(req, cfg)
  if (pathname === '/auth/google/callback') return finishGoogle(req, cfg, kv)

  const principal = await authenticate(req, cfg, kv)
  if (!principal) {
    return pathname === '/api' || pathname.startsWith('/api/')
      ? json(401, { error: 'Sign in again.' }, { 'x-bc-auth': 'required' })
      : redirect('/login')
  }
  if (pathname === '/logout/all' && post) {
    await revokeSessions(kv, principal.id)
    return redirect('/login', [clearSessionCookie(req)])
  }
  return principal
}
