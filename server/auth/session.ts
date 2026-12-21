import type { Principal } from '../types.js'
import type { Store } from '../storage/store.js'
import { mayUse, type AuthConfig } from './config.js'
import { b64urlText, fromB64urlText, hmac, safeEqual } from './crypto.js'

/**
 * Sessions are a signed, HttpOnly cookie. Each carries the user's "session
 * version"; bumping it ("sign out everywhere") ends every session they have.
 * Access is re-checked on every request, so removing an email takes effect at
 * once.
 */
export const COOKIE = 'bc_session'
const SESSION_DAYS = 30

interface Claims {
  sub: string
  m: 'google' | 'password'
  v: number
  exp: number
}

const versionKey = (email: string) => `session-version:${email}`
export const sessionVersion = async (kv: Store, email: string) => Number((await kv.get(versionKey(email))) ?? 0)
export async function revokeSessions(kv: Store, email: string) {
  await kv.put(versionKey(email), String((await sessionVersion(kv, email)) + 1))
}

/** Password sessions are also keyed by the password, so changing it ends them. */
const signingKey = (cfg: AuthConfig, m: Claims['m']) => (m === 'password' ? `${cfg.sessionSecret}|${cfg.password}` : cfg.sessionSecret)

export function readCookie(req: Request, name: string) {
  return new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.get('cookie') ?? '')?.[1] ?? null
}

export function cookie(req: Request, name: string, value: string, maxAge: number, path = '/') {
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : ''
  return `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`
}

export async function sessionCookie(req: Request, cfg: AuthConfig, kv: Store, sub: string, m: Claims['m']) {
  const maxAge = SESSION_DAYS * 86400
  const claims: Claims = { sub, m, v: await sessionVersion(kv, sub), exp: Math.floor(Date.now() / 1000) + maxAge }
  const body = b64urlText(JSON.stringify(claims))
  return cookie(req, COOKIE, `${body}.${await hmac(signingKey(cfg, m), body)}`, maxAge)
}

export const clearSessionCookie = (req: Request) => cookie(req, COOKIE, '', 0)

export async function authenticate(req: Request, cfg: AuthConfig, kv: Store): Promise<Principal | null> {
  const [body, sig] = (readCookie(req, COOKIE) ?? '').split('.')
  if (!body || !sig) return null
  let claims: Claims
  try {
    claims = JSON.parse(fromB64urlText(body)) as Claims
  } catch {
    return null
  }
  if (claims.m !== 'google' && claims.m !== 'password') return null
  if (!(await safeEqual(sig, await hmac(signingKey(cfg, claims.m), body)))) return null
  if (!(claims.exp > Date.now() / 1000) || !mayUse(cfg, claims.sub)) return null
  const isOwner = claims.sub === cfg.owner
  if (claims.m === 'password' && (!cfg.password || !isOwner)) return null
  if (claims.m === 'google' && !cfg.google) return null
  if (claims.v !== (await sessionVersion(kv, claims.sub))) return null
  return { id: claims.sub, method: claims.m, isOwner }
}
