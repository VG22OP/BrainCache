/**
 * Password sign-in for the deployed Worker.
 *
 * One password, set as the Worker secret APP_PASSWORD. Signing in sets a
 * session cookie: "<expiry>.<HMAC of expiry>", keyed by the password, so
 * changing the password signs every device out. Failed attempts are counted
 * per IP in KV to slow down guessing.
 */

export const COOKIE = 'bc_session'
const SESSION_DAYS = 30
const MAX_FAILS = 10
const FAIL_WINDOW_S = 15 * 60

interface Kv {
  get(key: string): Promise<string | null>
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>
}

const enc = new TextEncoder()

async function hmac(secret: string, data: string) {
  const key = await crypto.subtle.importKey('raw', enc.encode(`braincache-session:${secret}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)))
  return btoa(String.fromCharCode(...sig)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Compares in time independent of where the strings differ. */
async function safeEqual(a: string, b: string) {
  const [ha, hb] = await Promise.all([hmac('cmp', a), hmac('cmp', b)])
  let diff = ha.length ^ hb.length
  for (let i = 0; i < Math.min(ha.length, hb.length); i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i)
  return diff === 0
}

function readCookie(req: Request, name: string) {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.get('cookie') ?? '')
  return m?.[1] ?? null
}

export async function hasSession(req: Request, password: string) {
  const v = readCookie(req, COOKIE)
  if (!v) return false
  const [exp, sig] = v.split('.')
  if (!exp || !sig || !(Number(exp) > Date.now() / 1000)) return false
  return safeEqual(sig, await hmac(password, exp))
}

function sessionCookie(value: string, maxAge: number, secure: boolean) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

export async function handleLogin(req: Request, password: string, kv: Kv): Promise<Response> {
  const url = new URL(req.url)
  const secure = url.protocol === 'https:'
  if (req.method !== 'POST') return loginPage()
  const ip = req.headers.get('cf-connecting-ip') ?? 'local'
  const failKey = `login-fail:${ip}`
  const fails = Number((await kv.get(failKey)) ?? 0)
  if (fails >= MAX_FAILS) return loginPage('Too many attempts. Try again in 15 minutes.', 429)
  const form = await req.formData().catch(() => null)
  const given = String(form?.get('password') ?? '')
  if (!given || !(await safeEqual(given, password))) {
    await kv.put(failKey, String(fails + 1), { expirationTtl: FAIL_WINDOW_S })
    return loginPage('Wrong password.', 401)
  }
  const exp = String(Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400)
  return new Response(null, {
    status: 303,
    headers: { location: '/', 'set-cookie': sessionCookie(`${exp}.${await hmac(password, exp)}`, SESSION_DAYS * 86400, secure) },
  })
}

export function handleLogout(req: Request) {
  const secure = new URL(req.url).protocol === 'https:'
  return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': sessionCookie('', 0, secure) } })
}

export function loginPage(error = '', status = 200) {
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · BrainCache</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; }
  form { width: min(320px, 90vw); display: grid; gap: 12px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  input, button { font: inherit; padding: 10px 12px; border-radius: 8px; border: 1px solid #8886; }
  button { background: #2563eb; color: white; border: 0; cursor: pointer; }
  .err { color: #dc2626; font-size: 14px; margin: 0; }
</style></head>
<body><form method="post" action="/login">
  <h1>BrainCache</h1>
  <input type="password" name="password" placeholder="Password" autocomplete="current-password" autofocus required>
  ${error ? `<p class="err">${error}</p>` : ''}
  <button type="submit">Sign in</button>
</form></body></html>`
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}
