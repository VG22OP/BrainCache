<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { syncService, getProvider } from '../sync/syncService'
import type { Destination, MigrationReport } from '../sync/provider'
import { useLibrary } from '../knowledge/library'
import { useWorkspace } from '../stores/workspace'
import type { YouTubeSource } from '../knowledge/models'
import KnowledgeIcon from './knowledge/KnowledgeIcon.vue'
import AiSettings from './AiSettings.vue'

const props = defineProps<{ initialTab?: 'notion' | 'ai' }>()
const emit = defineEmits<{ close: [] }>()
const tab = ref<'notion' | 'ai'>(props.initialTab ?? 'notion')

// The databases the user created for this workspace.
const BOOKS_DATA_SOURCE = '40aad8d0-b78d-8073-ae0e-000b828d9e17'
const VIDEOS_DATA_SOURCE = '115e158b-799c-435b-9cd1-fb3b21ea1a19'

const provider = getProvider('notion')
const conn = computed(() => syncService.state.connections.get('notion'))
const ws = useWorkspace()
const serverConnected = ref<boolean | null>(null)
const busy = ref(false)
const error = ref<string | null>(null)
const token = ref('')
const query = ref('')
const destinations = ref<Destination[] | null>(null)
const choosingFor = ref<'pdf' | 'youtube' | null>(null)
const info = ref<string | null>(null)
const migrationReport = ref<MigrationReport | null>(null)

const pdfDestination = computed(() => conn.value?.destinations?.pdf ?? conn.value?.destination)
const youtubeDestination = computed(() => conn.value?.destinations?.youtube)
const currentDestinationId = computed(() =>
  choosingFor.value === 'youtube' ? youtubeDestination.value?.id : pdfDestination.value?.id,
)

const youtubeSources = computed(() =>
  [...ws.sources.values()]
    .filter((s): s is YouTubeSource => s.type === 'youtube')
    .map((s) => ({
      id: s.id,
      title: s.title ?? s.name,
      url: s.url,
      channelName: s.channelName,
      contentType: s.contentType ?? 'Video',
    })),
)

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
  if (s && !conn.value) {
    await syncService.saveConnection({ providerId: 'notion', accountName: s.accountName, cachedAt: Date.now() })
  }
}

async function connect() {
  const r = await run(() => provider.connect({ token: token.value.trim() }))
  if (!r) return
  token.value = ''
  serverConnected.value = true
  await syncService.saveConnection({ providerId: 'notion', accountName: r.accountName, cachedAt: Date.now() })
}

async function openPicker(slot: 'pdf' | 'youtube') {
  choosingFor.value = slot
  await search()
}

async function search() {
  destinations.value = (await run(() => provider.listDestinations(query.value))) ?? destinations.value
}

async function choose(d: Destination) {
  const slot = choosingFor.value
  if (!slot) return
  const prepared = await run(() => provider.prepareDestination(d.id))
  if (!prepared) return
  const current = conn.value
  const dest = { id: d.id, title: prepared.title, meta: prepared.meta, icon: d.icon }
  const destinations = { ...(current?.destinations ?? {}) }
  if (slot === 'pdf') destinations.pdf = dest
  else destinations.youtube = dest
  const library = slot === 'pdf' && current?.destination?.id !== d.id ? undefined : current?.library
  await syncService.saveConnection({
    providerId: 'notion',
    accountName: current?.accountName ?? 'Notion',
    // The original destination stays the PDF/Books destination.
    destination: slot === 'pdf' ? dest : current?.destination,
    destinations,
    ...(library ? { library } : {}),
    cachedAt: Date.now(),
  })
  choosingFor.value = null
}

/** One click to wire the two databases the user already created. */
async function useRecommended() {
  const books = await run(() => provider.prepareDestination(BOOKS_DATA_SOURCE))
  if (!books) return
  const videos = await run(() => provider.prepareDestination(VIDEOS_DATA_SOURCE))
  if (!videos) return
  const current = conn.value
  await syncService.saveConnection({
    providerId: 'notion',
    accountName: current?.accountName ?? 'Notion',
    destination: { id: BOOKS_DATA_SOURCE, title: books.title, meta: books.meta },
    destinations: {
      pdf: { id: BOOKS_DATA_SOURCE, title: books.title, meta: books.meta },
      youtube: { id: VIDEOS_DATA_SOURCE, title: videos.title, meta: videos.meta },
    },
    ...(current?.library ? { library: current.library } : {}),
    cachedAt: Date.now(),
  })
  info.value = 'BooksOP and VideosOP are now connected.'
}

/** Copy misfiled YouTube pages into VideosOP, then update local sync links. */
async function runMigration(dryRun: boolean, archiveOld = false) {
  const books = pdfDestination.value
  const videos = youtubeDestination.value
  if (!books || !videos) {
    error.value = 'Choose both destinations first.'
    return
  }
  if (!provider.migrateYouTube) {
    error.value = 'This provider does not support migration.'
    return
  }
  const report = await run(() =>
    provider.migrateYouTube!({
      booksDataSourceId: books.id,
      videosDataSourceId: videos.id,
      booksSchema: books.meta,
      videosSchema: videos.meta,
      sources: youtubeSources.value,
      dryRun,
      archiveOld,
    }),
  )
  if (!report) return
  migrationReport.value = report
  if (!dryRun && !archiveOld) {
    for (const page of report.pages) {
      if (page.status !== 'migrated' || !page.newPageId) continue
      for (const map of page.blockMap ?? []) {
        const rec = [...syncService.state.records.values()].find(
          (r) => r.externalId === map.oldBlockId,
        )
        if (rec) {
          const url = page.newPageUrl
            ? `${page.newPageUrl}#${map.newBlockId.replace(/-/g, '')}`
            : undefined
          await syncService.updateExternal(rec.captureId, map.newBlockId, url)
        }
      }
      for (const c of ws.captures.values()) {
        if (c.sourceId === page.sourceId) {
          ws.setCaptureKnowledgePage(c.id, `notion:${page.newPageId}`)
        }
      }
    }
    info.value = `Migrated ${report.pages.filter((p) => p.status === 'migrated').length} page(s).`
  } else if (archiveOld) {
    info.value = `Archived ${report.archived} old page(s).`
  }
}

// ---------- Library folders ----------
const lib = useLibrary()
/** '' = automatic, '-' = no folders, otherwise a property name. */
function folderChoice(libraryId: string) {
  const g = lib.libStateOf(libraryId).groupProp
  return g === undefined ? '' : g === null ? '-' : g
}
function onFolderChoice(libraryId: string, e: Event) {
  const v = (e.target as HTMLSelectElement).value
  void lib.setGroupProp(libraryId, v === '' ? undefined : v === '-' ? null : v)
}

async function disconnect() {
  await run(async () => {
    await provider.disconnect()
    await syncService.removeConnection('notion')
  })
  serverConnected.value = false
  choosingFor.value = null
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
      <div class="tabs" role="tablist" aria-label="Settings">
        <button role="tab" :aria-selected="tab === 'notion'" :class="{ on: tab === 'notion' }" @click="tab = 'notion'">Notion</button>
        <button role="tab" :aria-selected="tab === 'ai'" :class="{ on: tab === 'ai' }" @click="tab = 'ai'">AI keys</button>
      </div>
      <button class="x" @click="emit('close')">×</button>
    </header>

    <AiSettings v-if="tab === 'ai'" />
    <template v-else>

    <p v-if="error" class="error">{{ error }}</p>

    <!-- Not connected -->
    <section v-if="serverConnected === false && !busy">
      <p class="muted">
        Create an <b>internal integration</b> at
        <a href="https://www.notion.so/profile/integrations" target="_blank" rel="noreferrer">notion.so/profile/integrations</a>,
        copy its secret, and share your target databases with it (••• → Connections).
      </p>
      <form @submit.prevent="connect">
        <input v-model="token" type="password" placeholder="Integration secret (ntn_…)" autocomplete="off" />
        <button class="primary" :disabled="!token.trim() || busy">Connect</button>
      </form>
      <p class="muted small">The secret is stored only by the local server on this machine, never in the browser.</p>
    </section>

    <!-- Destination picker -->
    <section v-else-if="choosingFor">
      <p class="muted">
        Choose the <b>{{ choosingFor === 'pdf' ? 'PDF / Books' : 'Videos / YouTube' }}</b> destination.
        Each source gets one page there; captures are added as timestamped bullet points.
      </p>
      <form @submit.prevent="search">
        <input v-model="query" type="search" placeholder="Search databases" @keydown.esc="query = ''" />
        <button :disabled="busy">Search</button>
      </form>
      <ul class="list">
        <li v-if="destinations && !destinations.length" class="muted empty">
          No databases are shared with this integration yet. In Notion, open the database as a full page →
          <b>•••</b> (top right) → <b>Connections</b> → add your integration, then search again.
        </li>
        <li v-for="d in destinations ?? []" :key="d.id">
          <button :disabled="busy" :class="{ selected: currentDestinationId === d.id }" @click="choose(d)">
            <span class="dest"><KnowledgeIcon :icon="d.icon" kind="library" />{{ d.title }}</span>
            <small v-if="currentDestinationId === d.id">Current destination</small>
            <small v-else-if="d.subtitle">{{ d.subtitle }}</small>
          </button>
        </li>
      </ul>
      <button class="link" @click="choosingFor = null">Cancel</button>
    </section>

    <!-- Connected -->
    <section v-else-if="conn">
      <p class="muted small">Account: {{ conn.accountName }}</p>

      <div class="dests">
        <div class="dest-row">
          <div>
            <span class="dest-label">PDF / Books</span>
            <b>{{ pdfDestination?.title ?? 'Not chosen' }}</b>
          </div>
          <button :disabled="busy" @click="openPicker('pdf')">
            {{ pdfDestination ? 'Change' : 'Choose' }}
          </button>
        </div>
        <div class="dest-row">
          <div>
            <span class="dest-label">Videos / YouTube</span>
            <b>{{ youtubeDestination?.title ?? 'Not chosen' }}</b>
          </div>
          <button :disabled="busy" @click="openPicker('youtube')">
            {{ youtubeDestination ? 'Change' : 'Choose' }}
          </button>
        </div>
      </div>

      <button
        v-if="!pdfDestination || !youtubeDestination"
        class="primary recommended"
        :disabled="busy"
        @click="useRecommended"
      >
        Use BooksOP and VideosOP
      </button>

      <div v-if="pdfDestination && youtubeDestination" class="migration">
        <p class="muted small">
          Move YouTube pages that were created in BooksOP into VideosOP. Dry run first; nothing is
          archived until you ask.
        </p>
        <div class="row">
          <button :disabled="busy || !youtubeSources.length" @click="runMigration(true)">
            Dry run
          </button>
          <button
            v-if="migrationReport && migrationReport.pages.some((p) => p.status === 'would_migrate')"
            class="primary"
            :disabled="busy"
            @click="runMigration(false)"
          >
            Migrate
          </button>
          <button
            v-if="migrationReport && migrationReport.pages.some((p) => p.status === 'migrated' || p.status === 'already_migrated')"
            class="danger"
            :disabled="busy"
            @click="runMigration(false, true)"
          >
            Archive old pages
          </button>
        </div>
        <ul v-if="migrationReport" class="migration-list">
          <li v-for="p in migrationReport.pages" :key="p.sourceId">
            <span class="migration-title">{{ p.title }}</span>
            <span class="migration-status" :class="p.status">{{ p.status.replace('_', ' ') }}</span>
            <small>{{ p.blocks }} blocks · {{ p.copied }} copied · {{ p.skipped }} skipped</small>
            <small v-if="p.error" class="error">{{ p.error }}</small>
          </li>
        </ul>
        <p v-if="migrationReport && !migrationReport.pages.length" class="muted small">
          No misfiled YouTube pages found.
        </p>
      </div>

      <template v-for="l in lib.libraries" :key="l.id">
        <label class="field">
          <span>Folders in {{ l.title }}</span>
          <select :value="folderChoice(l.id)" :disabled="lib.refreshingIds.has(l.id)" @change="onFolderChoice(l.id, $event)">
            <option value="">
              Automatic{{
                lib.groupPropOf(l.id)
                  ? ` (${lib.groupPropOf(l.id)})`
                  : lib.libStateOf(l.id).shape?.parentProp
                    ? ` (${lib.libStateOf(l.id).shape?.parentProp})`
                    : ''
              }}
            </option>
            <option value="-">No folders</option>
            <option v-for="g in lib.libStateOf(l.id).shape?.groupCandidates ?? []" :key="g.name" :value="g.name">{{ g.name }}</option>
          </select>
        </label>
        <p v-if="lib.libStateOf(l.id).shape?.parentProp" class="muted small">
          {{ l.title }} is nested by “{{ lib.libStateOf(l.id).shape?.parentProp }}” (sub-items).
        </p>
      </template>

      <p class="muted small">
        {{ counts.pending }} queued · {{ counts.failed }} failed
        <span v-if="!syncService.state.serverReachable"> · local server unreachable</span>
        <span v-if="syncService.state.reconnectNeeded.has('notion')"> · reconnect needed</span>
      </p>
      <p v-if="counts.failed && counts.lastError" class="error">{{ counts.lastError }}</p>
      <div class="row">
        <button v-if="counts.failed" :disabled="busy" @click="syncService.retryAllFailed()">Retry failed</button>
        <button :disabled="busy" @click="syncEarlier">Sync earlier captures</button>
        <button class="danger" :disabled="busy" @click="disconnect">Disconnect</button>
      </div>
      <p v-if="info" class="muted small">{{ info }}</p>
    </section>

    <p v-else class="muted">{{ busy ? 'Checking…' : 'Local server unreachable. Start it with npm run dev.' }}</p>
    </template>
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
.tabs {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--hover);
}
.tabs button {
  padding: 4px 12px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  font-weight: 600;
}
.tabs button.on {
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--shadow-sm);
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
.recommended {
  width: 100%;
  margin-bottom: 10px;
}
.migration {
  margin-bottom: 10px;
  padding: 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-2);
}
.migration-list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 180px;
  overflow: auto;
}
.migration-list li {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 6px 0;
  border-top: 1px solid var(--border);
}
.migration-title {
  font-weight: 550;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.migration-status {
  align-self: flex-start;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--hover);
  color: var(--text-2);
  font-size: 10px;
  text-transform: uppercase;
}
.migration-status.migrated,
.migration-status.archived {
  background: var(--accent-soft);
  color: var(--accent);
}
.migration-status.failed {
  background: var(--danger-soft);
  color: var(--danger);
}
.migration-list small {
  color: var(--text-3);
  font-size: 11px;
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
.dests {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 10px;
}
.dest-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
}
.dest-row > div {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.dest-label {
  color: var(--text-3);
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.dest-row b {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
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
