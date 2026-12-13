<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { refreshAiStatus } from './aiStatus'

/**
 * Settings → AI keys. Keys are sent once to the local server, which stores
 * them (server/.data, git-ignored) and applies them immediately. The browser
 * only ever sees masked keys.
 */

interface AiSettingsView {
  gemini: {
    configured: boolean
    key: string | null
    keySource: 'app' | 'env' | null
    keyLooksValid: boolean | null
    model: string | null
    modelSource: 'app' | 'env' | null
  }
  text: {
    configured: boolean
    key: string | null
    keySource: 'app' | 'env' | null
    model: string | null
    baseUrl: string
    provider: string
  }
}
interface TestResult {
  ok: boolean
  message: string
  models?: string[]
}

const GROQ_URL = 'https://api.groq.com/openai/v1'
const GEMINI_MODELS = ['gemini-3.1-flash-lite', 'gemini-3-flash-preview', 'gemini-3.8-flash']

const view = ref<AiSettingsView | null>(null)
const loadError = ref<string | null>(null)
const busy = ref<string | null>(null)

const gKey = ref('')
const gModel = ref('')
const gResult = ref<TestResult | null>(null)
const tKey = ref('')
const tModel = ref('')
const tBase = ref('')
const tResult = ref<TestResult | null>(null)

const gKeyShapeWarning = computed(() => {
  const k = gKey.value.trim()
  return k && !/^AIza[0-9A-Za-z_-]{30,}$/.test(k)
    ? 'This doesn’t look like a Gemini API key. Keys from Google AI Studio start with “AIza”.'
    : null
})

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/ai${path}`, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } })
  const body = await res.json().catch(() => null)
  if (!res.ok || !body) throw new Error(body?.error ?? 'Local server unreachable — is `npm run dev` running?')
  return body as T
}

async function load() {
  try {
    view.value = await api<AiSettingsView>('/settings')
    gModel.value = view.value.gemini.model ?? ''
    tModel.value = view.value.text.model ?? ''
    tBase.value = view.value.text.baseUrl
    loadError.value = null
  } catch (e) {
    loadError.value = e instanceof Error ? e.message : String(e)
  }
}

async function run<T>(name: string, fn: () => Promise<T>) {
  busy.value = name
  try {
    return await fn()
  } catch (e) {
    loadError.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = null
    void refreshAiStatus()
  }
}

function testGemini() {
  return run('g-test', async () => {
    gResult.value = await api<TestResult>('/test', {
      method: 'POST',
      body: JSON.stringify({ provider: 'gemini', apiKey: gKey.value.trim() || undefined, model: gModel.value.trim() || undefined }),
    })
  })
}

function saveGemini() {
  return run('g-save', async () => {
    // Test first; never save a key Google rejects.
    if (gKey.value.trim()) {
      const r = await api<TestResult>('/test', {
        method: 'POST',
        body: JSON.stringify({ provider: 'gemini', apiKey: gKey.value.trim(), model: gModel.value.trim() || undefined }),
      })
      gResult.value = r
      if (!r.ok && !r.message.startsWith('Key works')) return
    }
    view.value = await api<AiSettingsView>('/settings', {
      method: 'PUT',
      body: JSON.stringify({
        ...(gKey.value.trim() ? { geminiKey: gKey.value.trim() } : {}),
        geminiModel: gModel.value.trim() || null,
      }),
    })
    gKey.value = ''
  })
}

function removeGemini() {
  return run('g-remove', async () => {
    view.value = await api<AiSettingsView>('/settings', { method: 'PUT', body: JSON.stringify({ geminiKey: null }) })
    gResult.value = null
  })
}

function testText() {
  return run('t-test', async () => {
    tResult.value = await api<TestResult>('/test', {
      method: 'POST',
      body: JSON.stringify({
        provider: 'text',
        apiKey: tKey.value.trim() || undefined,
        model: tModel.value.trim() || undefined,
        baseUrl: tBase.value.trim() || undefined,
      }),
    })
  })
}

function saveText() {
  return run('t-save', async () => {
    if (tKey.value.trim()) {
      const r = await api<TestResult>('/test', {
        method: 'POST',
        body: JSON.stringify({ provider: 'text', apiKey: tKey.value.trim(), baseUrl: tBase.value.trim() || undefined, model: tModel.value.trim() || undefined }),
      })
      tResult.value = r
      if (!r.ok && !r.message.startsWith('Key works')) return
    }
    view.value = await api<AiSettingsView>('/settings', {
      method: 'PUT',
      body: JSON.stringify({
        ...(tKey.value.trim() ? { textKey: tKey.value.trim() } : {}),
        textModel: tModel.value.trim() || null,
        textBaseUrl: tBase.value.trim() || null,
      }),
    })
    tKey.value = ''
  })
}

function removeText() {
  return run('t-remove', async () => {
    view.value = await api<AiSettingsView>('/settings', { method: 'PUT', body: JSON.stringify({ textKey: null }) })
    tResult.value = null
  })
}

function sourceLabel(s: 'app' | 'env' | null) {
  return s === 'app' ? 'set here' : s === 'env' ? 'from .env' : ''
}

onMounted(load)
</script>

<template>
  <div class="ai">
    <p v-if="loadError" class="error">{{ loadError }}</p>
    <p class="muted small">
      Keys are kept by the local server on this computer (never in the browser) and take effect immediately.
    </p>

    <!-- Gemini -->
    <section class="card">
      <h4>Gemini <small>YouTube transcripts, summaries, moments without captions</small></h4>
      <p class="status">
        <template v-if="view?.gemini.configured">
          Key <code>{{ view.gemini.key }}</code> <span class="muted">({{ sourceLabel(view.gemini.keySource) }})</span>
          <span v-if="view.gemini.keyLooksValid === false" class="warn"> · doesn’t look like a Gemini API key</span>
        </template>
        <span v-else class="warn">No key set</span>
      </p>
      <label class="field">
        <span>New API key</span>
        <input v-model="gKey" type="password" placeholder="AIza…" autocomplete="off" spellcheck="false" />
      </label>
      <p v-if="gKeyShapeWarning" class="warn small">{{ gKeyShapeWarning }}</p>
      <label class="field">
        <span>Model</span>
        <input v-model="gModel" list="gemini-models" placeholder="gemini-3.1-flash-lite" spellcheck="false" />
        <datalist id="gemini-models">
          <option v-for="m in gResult?.models ?? GEMINI_MODELS" :key="m" :value="m" />
        </datalist>
      </label>
      <div class="row">
        <button :disabled="!!busy" @click="testGemini">{{ busy === 'g-test' ? 'Testing…' : 'Test' }}</button>
        <button class="primary" :disabled="!!busy" @click="saveGemini">{{ busy === 'g-save' ? 'Saving…' : 'Save' }}</button>
        <button v-if="view?.gemini.keySource === 'app'" class="link" :disabled="!!busy" @click="removeGemini">Remove app key</button>
      </div>
      <p v-if="gResult" :class="gResult.ok ? 'ok small' : 'error small'">{{ gResult.message }}</p>
      <p class="muted small">
        Free key: <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">aistudio.google.com/apikey</a>
        → Create API key. The free tier allows about 20 requests a day per model.
      </p>
    </section>

    <!-- Text model -->
    <section class="card">
      <h4>Text model <small>{{ view?.text.provider ?? 'Groq' }} · moment points, Reflect, transcript summaries</small></h4>
      <p class="status">
        <template v-if="view?.text.key">
          Key <code>{{ view.text.key }}</code> <span class="muted">({{ sourceLabel(view.text.keySource) }})</span>
        </template>
        <span v-else class="warn">No key set</span>
      </p>
      <label class="field">
        <span>New API key</span>
        <input v-model="tKey" type="password" placeholder="gsk_… (Groq)" autocomplete="off" spellcheck="false" />
      </label>
      <label class="field">
        <span>Model</span>
        <input v-model="tModel" list="text-models" placeholder="openai/gpt-oss-120b" spellcheck="false" />
        <datalist id="text-models">
          <option v-for="m in tResult?.models ?? []" :key="m" :value="m" />
        </datalist>
      </label>
      <label class="field">
        <span>API URL</span>
        <input v-model="tBase" :placeholder="GROQ_URL" spellcheck="false" />
      </label>
      <div class="row">
        <button :disabled="!!busy" @click="testText">{{ busy === 't-test' ? 'Testing…' : 'Test' }}</button>
        <button class="primary" :disabled="!!busy" @click="saveText">{{ busy === 't-save' ? 'Saving…' : 'Save' }}</button>
        <button v-if="tBase !== GROQ_URL" class="link" :disabled="!!busy" @click="tBase = GROQ_URL">Use Groq URL</button>
        <button v-if="view?.text.keySource === 'app'" class="link" :disabled="!!busy" @click="removeText">Remove app key</button>
      </div>
      <p v-if="tResult" :class="tResult.ok ? 'ok small' : 'error small'">{{ tResult.message }}</p>
      <p class="muted small">
        Free key: <a href="https://console.groq.com/keys" target="_blank" rel="noreferrer">console.groq.com/keys</a>.
        Groq's free tier allows about 1,000 requests a day.
      </p>
    </section>
  </div>
</template>

<style scoped>
.ai {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: min(70vh, 640px);
  overflow-y: auto;
}
.card {
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-2);
}
h4 {
  margin: 0 0 6px;
  font-size: 13px;
}
h4 small {
  display: block;
  margin-top: 2px;
  color: var(--text-3);
  font-size: 11px;
  font-weight: 400;
}
.status {
  margin: 0 0 8px;
  font-size: 12px;
}
code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--hover);
  font-size: 11.5px;
}
.field {
  display: grid;
  grid-template-columns: 84px 1fr;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  color: var(--text-2);
  font-size: 12px;
}
.field input {
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
}
.row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 8px 0 4px;
}
button {
  padding: 5px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
button:disabled {
  opacity: 0.55;
  cursor: default;
}
button.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}
button.link {
  border: 0;
  background: none;
  color: var(--accent);
  padding: 5px 4px;
}
p {
  margin: 4px 0;
  line-height: 1.45;
}
.small {
  font-size: 11.5px;
}
.muted {
  color: var(--text-3);
}
.warn {
  color: var(--warn);
}
.ok {
  color: var(--ok);
}
.error {
  color: var(--danger);
}
a {
  color: var(--accent);
}
</style>
