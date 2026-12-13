/**
 * Sign-in for the deployed Worker.
 *
 * Google sign-in (OpenID Connect, authorization code + PKCE) is used when
 * GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set: only verified Google
 * accounts listed in ALLOWED_EMAILS get in, and the password form is off.
 * Until then, a single password (APP_PASSWORD) is the fallback.
 *
 * Sessions are a cookie "<expiry>.<email, base64url>.<HMAC>" signed with
 * SESSION_SECRET (or, if unset, a key derived from APP_PASSWORD). Every
 * request re-checks the email against ALLOWED_EMAILS, so removing an email
 * signs that person out. Failed password attempts are counted per IP in KV.
 */

export const COOKIE = 'bc_session'
const STATE_COOKIE = 'bc_oauth'
const SESSION_DAYS = 30
const MAX_FAILS = 10
const FAIL_WINDOW_S = 15 * 60
const PASSWORD_USER = 'password'

interface Kv {
  get(key: string): Promise<string | null>
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>
}

export interface AuthEnv {
  BRAINCACHE_KV: Kv
  APP_PASSWORD?: string
  SESSION_SECRET?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  /** Comma- or space-separated emails allowed to sign in with Google. */
  ALLOWED_EMAILS?: string
}

export interface AuthConfig {
  secret: string
  password: string | null
  google: { clientId: string; clientSecret: string; allowed: Set<string> } | null
}

/** null when nothing is configured: the Worker then serves no one. */
export function authConfig(env: AuthEnv): AuthConfig | null {
  const password = env.APP_PASSWORD?.trim() || null
  const clientId = env.GOOGLE_CLIENT_ID?.trim()
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim()
  const allowed = new Set(
    (env.ALLOWED_EMAILS ?? '')
      .split(/[\s,;]+/)
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  )
  const google = clientId && clientSecret && allowed.size ? { clientId, clientSecret, allowed } : null
  const secret = env.SESSION_SECRET?.trim() || (password ? `pw:${password}` : '')
  if (!secret || (!google && !password)) return null
  // Once Google sign-in is set up, the shared password no longer works.
  return { secret, password: google ? null : password, google }
}

const enc = new TextEncoder()

function b64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function b64urlText(s: string) {
  return b64url(enc.encode(s))
}
function fromB64urlText(s: string) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
}
function randomToken(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)))
}

async function hmac(secret: string, data: string) {
  const key = await crypto.subtle.importKey('raw', enc.encode(`braincache-session:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data))))
}

/** Compares in time independent of where the strings differ. */
async function safeEqual(a: string, b: string) {
  const [ha, hb] = await Promise.all([hmac('cmp', a), hmac('cmp', b)])
  let diff = ha.length ^ hb.length
  for (let i = 0; i < Math.min(ha.length, hb.length); i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i)
  return diff === 0
}

function readCookie(req: Request, name: string) {
  return new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.get('cookie') ?? '')?.[1] ?? null
}

function cookie(name: string, value: string, maxAge: number, secure: boolean, path = '/') {
  return `${name}=${value}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

const isSecure = (req: Request) => new URL(req.url).protocol === 'https:'

/** The signed-in user ('password' for the shared password), or null. */
export async function sessionUser(req: Request, cfg: AuthConfig) {
  const v = readCookie(req, COOKIE)
  if (!v) return null
  const [exp, who, sig] = v.split('.')
  if (!exp || !who || !sig || !(Number(exp) > Date.now() / 1000)) return null
  if (!(await safeEqual(sig, await hmac(cfg.secret, `${exp}.${who}`)))) return null
  let user: string
  try {
    user = fromB64urlText(who)
  } catch {
    return null
  }
  if (user === PASSWORD_USER) return cfg.password ? user : null
  return cfg.google?.allowed.has(user) ? user : null
}

async function startSession(req: Request, cfg: AuthConfig, user: string, extraCookies: string[] = []) {
  const exp = String(Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400)
  const who = b64urlText(user)
  const headers = new Headers({ location: '/' })
  headers.append('set-cookie', cookie(COOKIE, `${exp}.${who}.${await hmac(cfg.secret, `${exp}.${who}`)}`, SESSION_DAYS * 86400, isSecure(req)))
  for (const c of extraCookies) headers.append('set-cookie', c)
  return new Response(null, { status: 303, headers })
}

// ---------- Password (fallback until Google is configured) ----------

export async function handlePasswordLogin(req: Request, cfg: AuthConfig, kv: Kv): Promise<Response> {
  if (req.method !== 'POST' || !cfg.password) return loginPage(cfg)
  const ip = req.headers.get('cf-connecting-ip') ?? 'local'
  const failKey = `login-fail:${ip}`
  const fails = Number((await kv.get(failKey)) ?? 0)
  if (fails >= MAX_FAILS) return loginPage(cfg, 'Too many attempts. Try again in 15 minutes.', 429)
  const form = await req.formData().catch(() => null)
  const given = String(form?.get('password') ?? '')
  if (!given || !(await safeEqual(given, cfg.password))) {
    await kv.put(failKey, String(fails + 1), { expirationTtl: FAIL_WINDOW_S })
    return loginPage(cfg, 'Wrong password.', 401)
  }
  return startSession(req, cfg, PASSWORD_USER)
}

// ---------- Google ----------

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token'

const callbackUrl = (req: Request) => new URL('/auth/google/callback', req.url).toString()

async function sha256b64url(s: string) {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))))
}

export async function startGoogle(req: Request, cfg: AuthConfig): Promise<Response> {
  if (!cfg.google) return loginPage(cfg)
  const state = randomToken()
  const verifier = randomToken(48)
  const url = new URL(GOOGLE_AUTH)
  url.search = new URLSearchParams({
    client_id: cfg.google.clientId,
    redirect_uri: callbackUrl(req),
    response_type: 'code',
    scope: 'openid email',
    state,
    code_challenge: await sha256b64url(verifier),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString()
  const headers = new Headers({ location: url.toString() })
  headers.append('set-cookie', cookie(STATE_COOKIE, `${state}.${verifier}`, 600, isSecure(req), '/auth/google'))
  return new Response(null, { status: 303, headers })
}

export async function finishGoogle(req: Request, cfg: AuthConfig): Promise<Response> {
  if (!cfg.google) return loginPage(cfg)
  const url = new URL(req.url)
  const clearState = cookie(STATE_COOKIE, '', 0, isSecure(req), '/auth/google')
  const fail = (msg: string, status = 403) => {
    const res = loginPage(cfg, msg, status)
    res.headers.append('set-cookie', clearState)
    return res
  }
  if (url.searchParams.get('error')) return fail('Google sign-in was cancelled.', 400)

  const [state, verifier] = (readCookie(req, STATE_COOKIE) ?? '').split('.')
  const code = url.searchParams.get('code')
  if (!state || !verifier || !code || !(await safeEqual(state, url.searchParams.get('state') ?? ''))) {
    return fail('Sign-in expired. Please try again.', 400)
  }

  const tokenRes = await fetch(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: cfg.google.clientId,
      client_secret: cfg.google.clientSecret,
      redirect_uri: callbackUrl(req),
      grant_type: 'authorization_code',
      code_verifier: verifier,
    }),
  })
  const tokens = (await tokenRes.json().catch(() => null)) as { id_token?: string } | null
  if (!tokenRes.ok || !tokens?.id_token) return fail('Google sign-in failed. Please try again.', 502)

  // The ID token came straight from Google's token endpoint over TLS, so its
  // claims can be read without checking the signature (OpenID Connect 3.1.3.7).
  let claims: { aud?: string; iss?: string; exp?: number; email?: string; email_verified?: boolean | string }
  try {
    claims = JSON.parse(fromB64urlText(tokens.id_token.split('.')[1] ?? ''))
  } catch {
    return fail('Google sign-in failed. Please try again.', 502)
  }
  const email = claims.email?.toLowerCase() ?? ''
  const verified = claims.email_verified === true || claims.email_verified === 'true'
  const issOk = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com'
  if (claims.aud !== cfg.google.clientId || !issOk || !(Number(claims.exp) > Date.now() / 1000) || !email || !verified) {
    return fail('Google sign-in failed. Please try again.', 502)
  }
  if (!cfg.google.allowed.has(email)) return fail(`${escapeHtml(email)} isn’t allowed to use this BrainCache.`, 403)
  return startSession(req, cfg, email, [clearState])
}

// ---------- Pages ----------

export function handleLogout(req: Request) {
  return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': cookie(COOKIE, '', 0, isSecure(req)) } })
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

export function loginPage(cfg: AuthConfig, error = '', status = 200) {
  const google = cfg.google
    ? `<a class="google" href="/auth/google"><svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>Sign in with Google</a>`
    : ''
  const password = cfg.password
    ? `<form method="post" action="/login">
  <input type="password" name="password" placeholder="Password" autocomplete="current-password" ${google ? '' : 'autofocus'} required>
  <button type="submit">Sign in</button>
</form>`
    : ''
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · BrainCache</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; }
  main { width: min(320px, 90vw); display: grid; gap: 12px; }
  form { display: grid; gap: 12px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  input, button, .google { font: inherit; padding: 10px 12px; border-radius: 8px; border: 1px solid #8886; }
  button { background: #2563eb; color: white; border: 0; cursor: pointer; }
  .google { display: flex; align-items: center; justify-content: center; gap: 10px; text-decoration: none; color: inherit; background: #8881; }
  .google:hover { background: #8882; }
  .err { color: #dc2626; font-size: 14px; margin: 0; }
</style></head>
<body><main>
  <h1>BrainCache</h1>
  ${error ? `<p class="err">${error}</p>` : ''}
  ${google}
  ${password}
</main></body></html>`
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}
