import { getJson, type Store } from '../storage/store.js'
import { requestContext, setting, type AiState } from '../context.js'

/**
 * AI provider keys set from the app's Settings → AI tab, one set per user.
 *
 * They're kept in that user's store and resolved into the request context,
 * which ai.ts / gemini.ts / moments.ts read through setting(). Nothing is
 * written to process.env: it is shared by every request, so one user's key
 * could be used for another's. The browser only ever receives masked keys.
 */

const KEY = 'ai-keys'

/** Settings → setting names (also the env var names). */
const FIELDS = {
  geminiKey: 'GEMINI_API_KEY',
  geminiModel: 'GEMINI_MODEL',
  textKey: 'BRAINCACHE_AI_API_KEY',
  textModel: 'BRAINCACHE_AI_MODEL',
  textBaseUrl: 'BRAINCACHE_AI_BASE_URL',
} as const
type Field = keyof typeof FIELDS
export type AiSettingsPatch = Partial<Record<Field, string | null>>

const DEFAULT_TEXT_BASE_URL = 'https://api.openai.com/v1'
const GROQ_BASE_URL = 'https://api.groq.com/openai/v1'

function resolve(saved: AiState['saved'], fallback: AiState['fallback']): AiState {
  const values: Record<string, string> = {}
  for (const name of [...Object.values(FIELDS), 'GEMINI_MOMENT_MODEL']) {
    const field = (Object.keys(FIELDS) as Field[]).find((f) => FIELDS[f] === name)
    const v = (field ? saved[field] : undefined) ?? fallback[name]
    if (v) values[name] = v
  }
  return { saved, fallback, values }
}

/**
 * `useEnv` lends the server's own env keys to this user. Only the owner gets
 * them, so other users never spend the owner's quota.
 */
export async function loadAiSettings(store: Store, useEnv: boolean): Promise<AiState> {
  const fallback: Record<string, string> = {}
  if (useEnv) {
    for (const name of [...Object.values(FIELDS), 'GEMINI_MOMENT_MODEL']) {
      const v = process.env[name]?.trim()
      if (v) fallback[name] = v
    }
  }
  return resolve((await getJson<AiState['saved']>(store, KEY)) ?? {}, fallback)
}

export async function saveAiSettings(store: Store, patch: AiSettingsPatch) {
  const ctx = requestContext()
  const saved: Record<string, string> = { ...ctx.ai.saved }
  for (const [k, v] of Object.entries(patch) as [Field, string | null | undefined][]) {
    if (!(k in FIELDS) || v === undefined) continue
    const value = typeof v === 'string' ? v.trim() : ''
    if (value) saved[k] = value
    else delete saved[k] // null / '' = stop overriding the server's value
  }
  await store.put(KEY, JSON.stringify(saved))
  ctx.ai = resolve(saved, ctx.ai.fallback)
}

export function maskKey(key: string | undefined) {
  if (!key) return null
  return key.length <= 10 ? '••••' : `${key.slice(0, 4)}…${key.slice(-4)}`
}

function source(f: Field): 'app' | 'env' | null {
  const { saved, fallback } = requestContext().ai
  return saved[f] ? 'app' : fallback[FIELDS[f]] ? 'env' : null
}

/** Masked view for the Settings → AI tab. */
export function describeAiSettings() {
  const env = (f: Field) => setting(FIELDS[f])
  const gKey = env('geminiKey')
  return {
    gemini: {
      configured: !!gKey,
      key: maskKey(gKey),
      keySource: source('geminiKey'),
      keyLooksValid: gKey ? looksLikeGeminiKey(gKey) : null,
      model: env('geminiModel') ?? null,
      modelSource: source('geminiModel'),
    },
    text: {
      configured: !!env('textKey') && !!env('textModel'),
      key: maskKey(env('textKey')),
      keySource: source('textKey'),
      model: env('textModel') ?? null,
      baseUrl: env('textBaseUrl') ?? DEFAULT_TEXT_BASE_URL,
      provider: providerName(env('textBaseUrl') ?? DEFAULT_TEXT_BASE_URL),
    },
  }
}

/** Gemini API keys from AI Studio start with "AIza"; other Google tokens are rejected. */
export function looksLikeGeminiKey(key: string) {
  return /^AIza[0-9A-Za-z_-]{30,}$/.test(key.trim())
}

function providerName(baseUrl: string) {
  if (baseUrl.includes('groq.com')) return 'Groq'
  if (baseUrl.includes('openai.com')) return 'OpenAI'
  if (baseUrl.includes('openrouter.ai')) return 'OpenRouter'
  return 'OpenAI-compatible'
}

export interface KeyTestResult {
  ok: boolean
  message: string
  models?: string[]
}

/** Check a Gemini key (the given one, or the current one) by listing models. */
export async function testGemini(apiKey?: string, model?: string): Promise<KeyTestResult> {
  const key = (apiKey ?? setting('GEMINI_API_KEY') ?? '').trim()
  if (!key) return { ok: false, message: 'No Gemini key set.' }
  const shapeWarning = looksLikeGeminiKey(key)
    ? ''
    : ' This doesn’t look like a Gemini API key (they start with “AIza”); it may be an access token, which expires.'
  let res: Response
  try {
    res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
      headers: { 'x-goog-api-key': key },
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    return { ok: false, message: 'Could not reach Google. Check your connection.' }
  }
  const body = (await res.json().catch(() => null)) as {
    models?: Array<{ name: string; supportedGenerationMethods?: string[] }>
    error?: { message?: string; details?: Array<{ reason?: string }> }
  } | null
  if (!res.ok) {
    const reason = body?.error?.details?.find((d) => d.reason)?.reason
    const why = reason === 'API_KEY_INVALID' || reason === 'ACCESS_TOKEN_TYPE_UNSUPPORTED' ? 'Google rejected this key.' : body?.error?.message ?? `HTTP ${res.status}`
    return { ok: false, message: `${why}${shapeWarning}` }
  }
  const models = (body?.models ?? [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((m) => /gemini/.test(m) && !/image|tts|embedding|live|audio/.test(m))
  const want = (model ?? setting('GEMINI_MODEL') ?? '').trim()
  const modelNote = want && !models.includes(want) ? ` Model “${want}” isn’t available to this key.` : ''
  return { ok: !modelNote, message: `Key works (${models.length} models available).${modelNote}${shapeWarning}`, models }
}

/** Check an OpenAI-compatible key (Groq, OpenAI, …) by listing models. */
export async function testText(apiKey?: string, baseUrl?: string, model?: string): Promise<KeyTestResult> {
  const key = (apiKey ?? setting('BRAINCACHE_AI_API_KEY') ?? '').trim()
  const base = (baseUrl ?? setting('BRAINCACHE_AI_BASE_URL') ?? DEFAULT_TEXT_BASE_URL).trim().replace(/\/$/, '')
  if (!key) return { ok: false, message: 'No key set.' }
  let res: Response
  try {
    res = await fetch(`${base}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) })
  } catch {
    return { ok: false, message: `Could not reach ${base}.` }
  }
  const body = (await res.json().catch(() => null)) as { data?: Array<{ id: string }>; error?: { message?: string } } | null
  if (!res.ok) return { ok: false, message: body?.error?.message ?? `The provider returned ${res.status}.` }
  const models = (body?.data ?? []).map((m) => m.id).filter((m) => !/whisper|tts|guard|embed|playai|orpheus/i.test(m))
  const want = (model ?? setting('BRAINCACHE_AI_MODEL') ?? '').trim()
  const modelNote = want && !models.includes(want) ? ` Model “${want}” isn’t available to this key.` : ''
  return { ok: !modelNote, message: `Key works (${models.length} models available).${modelNote}`, models }
}

export { GROQ_BASE_URL }
