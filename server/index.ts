import './env.js'
import { serve } from '@hono/node-server'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.js'
import type { Store } from './store.js'

/**
 * Local dev server (npm run dev). Secrets live in server/.data/ (git-ignored),
 * and only requests addressed to localhost are accepted. The deployed version
 * is server/worker.ts.
 */

// API_PORT, not PORT: dev launchers set PORT for the web server (5173), and the
// Vite proxy in vite.config.ts expects the API on 8787.
const PORT = Number(process.env.API_PORT ?? 8787)
const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '.data')
const file = (key: string) => join(DATA_DIR, `${key}.json`)

const fileStore: Store = {
  async get(key) {
    try {
      return await readFile(file(key), 'utf8')
    } catch {
      return null
    }
  },
  async put(key, value) {
    await mkdir(DATA_DIR, { recursive: true })
    await writeFile(file(key), value, { mode: 0o600 })
  },
  async delete(key) {
    await rm(file(key), { force: true })
  },
}

const app = createApp({
  store: fileStore,
  // Only accept requests addressed to localhost (blocks DNS-rebinding).
  guard: async (c, next) => {
    const host = (c.req.header('host') ?? '').replace(/:\d+$/, '')
    if (host !== 'localhost' && host !== '127.0.0.1') return c.json({ error: 'Forbidden host' }, 403)
    await next()
  },
})

const connected = !!(await fileStore.get('notion'))
serve({ fetch: app.fetch, port: PORT, hostname: '127.0.0.1' }, () => {
  console.log(`BrainCache API on http://127.0.0.1:${PORT} (Notion ${connected ? 'connected' : 'not connected'})`)
})
