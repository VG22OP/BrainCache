<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { syncService, getProvider } from '../sync/syncService'
import type { Destination } from '../sync/provider'
import { useLibrary } from '../knowledge/library'
import KnowledgeIcon from './knowledge/KnowledgeIcon.vue'

const emit = defineEmits<{ close: [] }>()

const provider = getProvider('notion')
const conn = computed(() => syncService.state.connections.get('notion'))
const serverConnected = ref<boolean | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)
const token = ref('')
const query = ref('')
const destinations = ref<Destination[] | null>(null)
const choosing = ref(false)
const info = ref<string | null>(null)

const counts = computed(() => {
  let failed = 0
  let pending = 0
  // Most recent failure reason: captures have no card on the canvas to show it.
  let lastError: { at: number; message: string } | null = null
  for (const r of syncService.state.records.values()) {
    if (r.status === 'failed') {
      failed++
      if (r.lastError && (!lastError || r.updatedAt > lastError.at)) lastError = { at: r.updatedAt, message: r.lastError }
    } else if (r.status === 'pending' || r.status === 'syncing') pending++
  }
  return { failed, pending, lastError: lastError?.message }
})

async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
  busy.value = true
  error.value = null
  try {
    return await fn()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}

async function refreshStatus() {
  const s = await run(() => provider.status())
  serverConnected.value = s === undefined ? null : !!s
  if (s && !conn.value?.destination) await openPicker()
}

async function connect() {
  const r = await run(() => provider.connect({ token: token.value.trim() }))
  if (!r) return
  token.value = ''
  serverConnected.value = true
  await syncService.saveConnection({ providerId: 'notion', accountName: r.accountName, cachedAt: Date.now() })
  await openPicker()
}

async function openPicker() {
  choosing.value = true
  await search()
}

async function search() {
  destinations.value = (await run(() => provider.listDestinations(query.value))) ?? destinations.value
}

async function choose(d: Destination) {
  const prepared = await run(() => provider.prepareDestination(d.id))
  if (!prepared) return
  const same = conn.value?.destination?.id === d.id
  await syncService.saveConnection({
    providerId: 'notion',
    accountName: conn.value?.accountName ?? 'Notion',
    destination: { id: d.id, title: prepared.title, meta: prepared.meta, icon: d.icon },
    // A different library starts with fresh display/refresh state.
    ...(same && conn.value?.library ? { library: conn.value.library } : {}),
    cachedAt: Date.now(),
  })
  choosing.value = false
}

// ---------- Library folders ----------
const lib = useLibrary()
const shape = computed(() => conn.value?.library?.shape)
/** '' = automatic, '-' = no folders, otherwise a property name. */
const folderChoice = computed(() => {
  const g = conn.value?.library?.groupProp
  return g === undefined ? '' : g === null ? '-' : g
})
function onFolderChoice(e: Event) {
  const v = (e.target as HTMLSelectElement).value
  void lib.setGroupProp(v === '' ? undefined : v === '-' ? null : v)
}

async function disconnect() {
  await run(async () => {
    await provider.disconnect()
    await syncService.removeConnection('notion')
  })
  serverConnected.value = false
  choosing.value = false
}

async function syncEarlier() {
  const n = await run(() => syncService.enqueueUnsynced())
  info.value = n ? `Queued ${n} earlier capture${n === 1 ? '' : 's'}.` : 'Everything is already queued or synced.'
}

onMounted(refreshStatus)
</script>

<template>
  <div class="panel" @pointerdown.stop>
    <header>
      <strong>Knowledge provider · Notion</strong>
      <button class="x" @click="emit('close')">×</button>
    </header>

    <p v-if="error" class="error">{{ error }}</p>

    <!-- Not connected -->
    <section v-if="serverConnected === false && !busy">
      <p class="muted">
        Create an <b>internal integration</b> at
        <a href="https://www.notion.so/profile/integrations" target="_blank" rel="noreferrer">notion.so/profile/integrations</a>,
        copy its secret, and share your target database with it (••• → Connections).
      </p>
      <form @submit.prevent="connect">
        <input v-model="token" type="password" placeholder="Integration secret (ntn_…)" autocomplete="off" />
        <button class="primary" :disabled="!token.trim() || busy">Connect</button>
      </form>
      <p class="muted small">The secret is stored only by the local server on this machine, never in the browser.</p>
    </section>

    <!-- Destination picker -->
    <section v-else-if="choosing">
      <p class="muted">Choose your <b>Knowledge Library</b>: the database shown in the sidebar and where captures go. Each PDF gets a page there (or the page you pick), and each capture is added to it as a bullet point. BrainCache adds the Source ID and Last captured properties if they're missing.</p>
      <form @submit.prevent="search">
        <input v-model="query" placeholder="Search databases…" />
        <button :disabled="busy">Search</button>
      </form>
      <ul class="list">
        <li v-if="destinations && !destinations.length" class="muted empty">
          No databases are shared with this integration yet. In Notion, open the database as a full page →
          <b>•••</b> (top right) → <b>Connections</b> → add your integration, then search again.
        </li>
        <li v-for="d in destinations ?? []" :key="d.id">
          <button :disabled="busy" :class="{ selected: conn?.destination?.id === d.id }" @click="choose(d)">
            <span class="dest"><KnowledgeIcon :icon="d.icon" kind="library" />{{ d.title }}</span>
            <small v-if="conn?.destination?.id === d.id">Current library</small>
            <small v-else-if="d.subtitle">{{ d.subtitle }}</small>
          </button>
        </li>
      </ul>
      <button v-if="conn?.destination" class="link" @click="choosing = false">Cancel</button>
    </section>

    <!-- Connected -->
    <section v-else-if="conn?.destination">
      <p class="dest">
        <KnowledgeIcon :icon="conn.destination.icon" kind="library" />
        <span>Library: <b>{{ conn.destination.title }}</b> <span class="muted">· {{ conn.accountName }}</span></span>
      </p>
      <label class="field">
        <span>Folders in the sidebar</span>
        <select :value="folderChoice" :disabled="lib.refreshing" @change="onFolderChoice">
          <option value="">Automatic{{ lib.groupProp ? ` (${lib.groupProp})` : shape?.parentProp ? ` (${shape.parentProp})` : '' }}</option>
          <option value="-">No folders</option>
          <option v-for="g in shape?.groupCandidates ?? []" :key="g.name" :value="g.name">{{ g.name }}</option>
        </select>
      </label>
      <p v-if="shape?.parentProp" class="muted small">Nested by “{{ shape.parentProp }}” (sub-items).</p>
      <p class="muted small">
        {{ counts.pending }} queued · {{ counts.failed }} failed
        <span v-if="!syncService.state.serverReachable"> · local server unreachable</span>
        <span v-if="syncService.state.reconnectNeeded.has('notion')"> · reconnect needed</span>
      </p>
      <p v-if="counts.failed && counts.lastError" class="error">{{ counts.lastError }}</p>
      <div class="row">
        <button v-if="counts.failed" :disabled="busy" @click="syncService.retryAllFailed()">Retry failed</button>
        <button :disabled="busy" @click="syncEarlier">Sync earlier captures</button>
        <button :disabled="busy" @click="openPicker">Change library</button>
        <button class="danger" :disabled="busy" @click="disconnect">Disconnect</button>
      </div>
      <p v-if="info" class="muted small">{{ info }}</p>
    </section>

    <p v-else class="muted">{{ busy ? 'Checking…' : 'Local server unreachable. Start it with npm run dev.' }}</p>
  </div>
</template>

<style scoped>
.panel {
  position: absolute;
  top: 60px;
  right: 12px;
  width: 360px;
  max-width: calc(100vw - 24px);
  padding: 14px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: var(--shadow-lg);
  z-index: 40;
  font-size: 13px;
}
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.x {
  border: 0;
  background: none;
  font-size: 18px;
  color: var(--text-3);
  cursor: pointer;
}
p {
  margin: 0 0 10px;
  line-height: 1.45;
}
.muted {
  color: var(--text-2);
}
.small {
  font-size: 12px;
}
.error {
  color: var(--danger);
}
a {
  color: var(--accent);
}
form {
  display: flex;
  gap: 6px;
  margin-bottom: 10px;
}
input {
  flex: 1;
  min-width: 0;
  padding: 7px 9px;
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
}
button {
  padding: 6px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  cursor: pointer;
}
button:disabled {
  opacity: 0.5;
  cursor: default;
}
button.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}
button.danger {
  color: var(--danger);
}
button.link {
  border: 0;
  padding: 0;
  color: var(--accent);
  background: none;
}
.row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 8px;
}
.list {
  list-style: none;
  margin: 0 0 10px;
  padding: 0;
  max-height: 240px;
  overflow: auto;
}
.list button {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  margin-bottom: 4px;
  text-align: left;
}
.list .empty {
  line-height: 1.45;
}
.dest {
  display: flex;
  align-items: center;
  gap: 6px;
}
.list button.selected {
  border-color: var(--accent);
}
.field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
  color: var(--text-2);
}
.field select {
  min-width: 0;
  max-width: 180px;
  padding: 4px 6px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
}
.list small {
  color: var(--text-3);
}
</style>
