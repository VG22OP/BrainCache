import type { Store } from '../storage/store.js'
import { mayUse, type AuthConfig } from './config.js'
import { fromB64urlText, randomToken, safeEqual, sha256 } from './crypto.js'
import { loginPage } from './pages.js'
import { cookie, readCookie, sessionCookie } from './session.js'
import { redirect } from './http.js'

/** Google sign-in: OpenID Connect, authorization code flow with PKCE. */

const STATE_COOKIE = 'bc_oauth'
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const callbackUrl = (req: Request) => new URL('/auth/google/callback', req.url).toString()

export async function startGoogle(req: Request, cfg: AuthConfig): Promise<Response> {
  if (!cfg.google) return loginPage(cfg)
  const state = randomToken()
  const verifier = randomToken(48)
  const url = new URL(AUTH_URL)
  url.search = new URLSearchParams({
    client_id: cfg.google.clientId,
    redirect_uri: callbackUrl(req),
    response_type: 'code',
    scope: 'openid email',
    state,
    code_challenge: await sha256(verifier),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString()
  return redirect(url.toString(), [cookie(req, STATE_COOKIE, `${state}.${verifier}`, 600, '/auth/google')])
}

interface IdClaims {
  aud?: string
  iss?: string
  exp?: number
  email?: string
  email_verified?: boolean | string
}

export async function finishGoogle(req: Request, cfg: AuthConfig, kv: Store): Promise<Response> {
  if (!cfg.google) return loginPage(cfg)
  const url = new URL(req.url)
  const clearState = cookie(req, STATE_COOKIE, '', 0, '/auth/google')
  const fail = (msg: string, status: number) => {
    const res = loginPage(cfg, msg, status)
    res.headers.append('set-cookie', clearState)
    return res
  }
  const failed = () => fail('Google sign-in failed. Please try again.', 502)
  if (url.searchParams.get('error')) return fail('Google sign-in was cancelled.', 400)

  const [state, verifier] = (readCookie(req, STATE_COOKIE) ?? '').split('.')
  const code = url.searchParams.get('code')
  if (!state || !verifier || !code || !(await safeEqual(state, url.searchParams.get('state') ?? ''))) {
    return fail('Sign-in expired. Please try again.', 400)
  }

  const res = await fetch(TOKEN_URL, {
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
  const tokens = (await res.json().catch(() => null)) as { id_token?: string } | null
  if (!res.ok || !tokens?.id_token) return failed()

  // The ID token came straight from Google's token endpoint over TLS, so its
  // claims can be read without checking the signature (OpenID Connect 3.1.3.7).
  let claims: IdClaims
  try {
    claims = JSON.parse(fromB64urlText(tokens.id_token.split('.')[1] ?? '')) as IdClaims
  } catch {
    return failed()
  }
  const email = claims.email?.toLowerCase() ?? ''
  const verified = claims.email_verified === true || claims.email_verified === 'true'
  const issuerOk = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com'
  if (claims.aud !== cfg.google.clientId || !issuerOk || !(Number(claims.exp) > Date.now() / 1000) || !email || !verified) return failed()
  if (!mayUse(cfg, email)) return fail(`${email} isn’t allowed to use this BrainCache.`, 403)
  return redirect('/', [await sessionCookie(req, cfg, kv, email, 'google'), clearState])
}
