import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker, { type Env } from '../server/runtime/worker.js'

const BASE = 'https://bc.example.dev'
const OWNER = 'owner@example.com'
const FRIEND = 'friend@example.com'

function setup(overrides: Partial<Env> = {}) {
  const kv = new Map<string, string>()
  const env: Env = {
    BRAINCACHE_KV: {
      get: async (k) => kv.get(k) ?? null,
      put: async (k, v) => void kv.set(k, v),
      delete: async (k) => void kv.delete(k),
    },
    ASSETS: { fetch: async () => new Response('<app>', { headers: { 'content-type': 'text/html' } }) },
    SESSION_SECRET: 'test-session-secret',
    ALLOWED_EMAILS: `${OWNER}, ${FRIEND}`,
    GOOGLE_CLIENT_ID: 'client-id',
    GOOGLE_CLIENT_SECRET: 'client-secret',
    APP_PASSWORD: 'test-password',
    ...overrides,
  }
  const call = (path: string, init: RequestInit = {}) => worker.fetch(new Request(BASE + path, init), env)
  return { kv, env, call }
}
type App = ReturnType<typeof setup>

const sessionOf = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith('bc_session='))?.split(';')[0]

const passwordLogin = (app: App, email: string, password = 'test-password') =>
  app.call('/login', { method: 'POST', body: new URLSearchParams({ email, password }) })

/** Runs the Google flow with Google's token endpoint faked. */
async function googleLogin(app: App, email: string, claims: object = {}) {
  const start = await app.call('/auth/google')
  const state = new URL(start.headers.get('location')!).searchParams.get('state')
  const cookie = start.headers.get('set-cookie')!.split(';')[0]!
  const payload = { iss: 'https://accounts.google.com', aud: 'client-id', exp: Date.now() / 1000 + 300, email, email_verified: true, ...claims }
  const real = globalThis.fetch
  globalThis.fetch = async () => Response.json({ id_token: `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s` })
  try {
    return await app.call(`/auth/google/callback?code=c&state=${state}`, { headers: { cookie } })
  } finally {
    globalThis.fetch = real
  }
}

const signedIn = async (app: App, email: string) => ({ cookie: sessionOf(await googleLogin(app, email))! })
const putAi = (app: App, who: Record<string, string>, body: object) =>
  app.call('/api/ai/settings', { method: 'PUT', headers: { ...who, 'content-type': 'application/json' }, body: JSON.stringify(body) })
const getAi = async (app: App, who: Record<string, string>) =>
  (await (await app.call('/api/ai/settings', { headers: who })).json()) as { text: { model: string | null; key: string | null }; gemini: { configured: boolean } }

test('signed-out requests are turned away', async () => {
  const app = setup()
  assert.equal((await app.call('/')).headers.get('location'), '/login')
  const api = await app.call('/api/me')
  assert.equal(api.status, 401)
  assert.equal(api.headers.get('x-bc-auth'), 'required')
  assert.equal((await app.call('/api/me', { headers: { cookie: 'bc_session=eyJ9.forged' } })).status, 401)
})

test('half-configured deployments serve nobody', async () => {
  for (const missing of [{ SESSION_SECRET: '' }, { ALLOWED_EMAILS: '' }, { GOOGLE_CLIENT_ID: '', APP_PASSWORD: '' }]) {
    const app = setup(missing)
    assert.equal((await app.call('/')).status, 500)
    assert.equal((await app.call('/healthz')).status, 503)
  }
})

test('Google sign-in: allowlist and token checks', async () => {
  const app = setup()
  const ok = await googleLogin(app, OWNER)
  assert.equal(ok.status, 303)
  const me = await app.call('/api/me', { headers: { cookie: sessionOf(ok)! } })
  assert.deepEqual(await me.json(), { id: OWNER, method: 'google', isOwner: true })
  assert.equal((await googleLogin(app, 'stranger@example.com')).status, 403)
  for (const bad of [{ aud: 'other' }, { iss: 'https://evil.example' }, { email_verified: false }, { exp: 1 }]) {
    assert.equal((await googleLogin(app, OWNER, bad)).status, 502)
  }
  assert.equal((await app.call('/auth/google/callback?code=c&state=nope')).status, 400)
})

test('open signup lets any verified account in, never as owner', async () => {
  const app = setup({ ALLOWED_EMAILS: `${OWNER} *` })
  const res = await googleLogin(app, 'stranger@example.com')
  const me = (await (await app.call('/api/me', { headers: { cookie: sessionOf(res)! } })).json()) as { isOwner: boolean }
  assert.equal(me.isOwner, false)
})

test('the password works for the owner only, and locks out guessing', async () => {
  const app = setup()
  assert.equal((await passwordLogin(app, OWNER)).status, 303)
  assert.equal((await passwordLogin(app, FRIEND)).status, 401)
  for (let i = 0; i < 9; i++) await passwordLogin(app, OWNER, 'wrong')
  assert.equal((await passwordLogin(app, OWNER)).status, 429)
})

test('each user has their own settings, encrypted at rest', async () => {
  const app = setup()
  const owner = await signedIn(app, OWNER)
  const friend = await signedIn(app, FRIEND)
  await putAi(app, owner, { textKey: 'sk-owner-secret-value', textModel: 'owner-model' })
  await putAi(app, friend, { textModel: 'friend-model' })
  assert.equal((await getAi(app, owner)).text.model, 'owner-model')
  const theirs = await getAi(app, friend)
  assert.equal(theirs.text.model, 'friend-model')
  assert.equal(theirs.text.key, null)
  assert.ok(![...app.kv.values()].join().includes('sk-owner-secret-value'))
})

test('concurrent requests never see each other’s settings', async () => {
  const app = setup()
  const owner = await signedIn(app, OWNER)
  const friend = await signedIn(app, FRIEND)
  await putAi(app, owner, { textModel: 'owner-model' })
  await putAi(app, friend, { textModel: 'friend-model' })
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => getAi(app, i % 2 ? friend : owner)))
  results.forEach((r, i) => assert.equal(r.text.model, i % 2 ? 'friend-model' : 'owner-model'))
})

test('the server’s own AI keys are lent to the owner only', async () => {
  process.env.GEMINI_API_KEY = 'server-key'
  try {
    const app = setup()
    assert.equal((await getAi(app, await signedIn(app, OWNER))).gemini.configured, true)
    assert.equal((await getAi(app, await signedIn(app, FRIEND))).gemini.configured, false)
  } finally {
    delete process.env.GEMINI_API_KEY
  }
})

test('the owner keeps the connection saved by the single-user version', async () => {
  const app = setup()
  app.kv.set('notion', JSON.stringify({ token: 't', accountName: 'Old workspace' }))
  const get = async (email: string) =>
    (await (await app.call('/api/notion/connection', { headers: await signedIn(app, email) })).json()) as { connected: boolean }
  assert.equal((await get(OWNER)).connected, true)
  assert.equal((await get(FRIEND)).connected, false)
})

test('sessions end on sign-out-everywhere, password change and removal', async () => {
  const app = setup()
  const google = await signedIn(app, FRIEND)
  const password = { cookie: sessionOf(await passwordLogin(app, OWNER))! }
  const status = async (who: Record<string, string>) => (await app.call('/api/me', { headers: who })).status

  app.env.APP_PASSWORD = 'changed'
  assert.equal(await status(password), 401)
  app.env.ALLOWED_EMAILS = OWNER
  assert.equal(await status(google), 401)
  app.env.ALLOWED_EMAILS = `${OWNER} ${FRIEND}`
  assert.equal(await status(google), 200)
  await app.call('/logout/all', { method: 'POST', headers: google })
  assert.equal(await status(google), 401)
})

test('cross-site writes are refused and responses carry security headers', async () => {
  const app = setup()
  const owner = await signedIn(app, OWNER)
  const res = await putAi(app, { ...owner, origin: 'https://evil.example' }, { textModel: 'x' })
  assert.equal(res.status, 403)
  const page = await app.call('/', { headers: owner })
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('x-frame-options'), 'DENY')
  assert.match(page.headers.get('strict-transport-security')!, /max-age/)
})
