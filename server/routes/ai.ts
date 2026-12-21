import type { Hono } from 'hono'
import { describeAiSettings, saveAiSettings, testGemini, testText, type AiSettingsPatch } from '../services/aiSettings.js'
import type { AppEnv } from '../types.js'

export function aiRoutes(app: Hono<AppEnv>) {
  // ---------- AI keys (Settings → AI); keys stay on this server ----------

  app.get('/api/ai/settings', (c) => c.json(describeAiSettings()))

  app.put('/api/ai/settings', async (c) => {
    await saveAiSettings(c.get('store'), await c.req.json<AiSettingsPatch>())
    return c.json(describeAiSettings())
  })

  app.post('/api/ai/test', async (c) => {
    const body = await c.req.json<{ provider: 'gemini' | 'text'; apiKey?: string; model?: string; baseUrl?: string }>()
    const key = body.apiKey?.trim() || undefined
    return c.json(
      body.provider === 'gemini'
        ? await testGemini(key, body.model?.trim() || undefined)
        : await testText(key, body.baseUrl?.trim() || undefined, body.model?.trim() || undefined),
    )
  })
}
