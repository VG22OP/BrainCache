// Post-deploy check: the live site is up and closed to signed-out visitors.
// Usage: node scripts/smoke.mjs [url]   (or set SMOKE_URL)
const base = (process.argv[2] || process.env.SMOKE_URL || 'https://braincache.braincache.workers.dev').replace(/\/$/, '')
const get = (path, init) => fetch(base + path, { redirect: 'manual', ...init })

const checks = [
  ['health check passes', async () => (await get('/healthz')).status === 200],
  ['app redirects to sign-in', async () => (await get('/')).headers.get('location')?.endsWith('/login')],
  ['API refuses signed-out calls', async () => (await get('/api/me')).status === 401],
  ['forged session is refused', async () => (await get('/api/me', { headers: { cookie: 'bc_session=a.b' } })).status === 401],
  ['sign-in page loads with security headers', async () => {
    const r = await get('/login')
    return r.status === 200 && r.headers.get('x-frame-options') === 'DENY'
  }],
]

let failed = 0
for (const [name, run] of checks) {
  let ok = false
  // A new version can take a few seconds to reach every location.
  for (let attempt = 0; attempt < 5 && !ok; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 3000))
    ok = !!(await run().catch(() => false))
  }
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`)
}
process.exit(failed ? 1 : 0)
