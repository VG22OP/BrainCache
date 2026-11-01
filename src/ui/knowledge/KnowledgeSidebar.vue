<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useLibrary } from '../../knowledge/library'
import { useTopicView } from '../../knowledge/topicView'
import { useWorkspace } from '../../stores/workspace'
import { syncService } from '../../sync/syncService'
import KnowledgeTreeNode from './KnowledgeTreeNode.vue'
import KnowledgeIcon from './KnowledgeIcon.vue'

const emit = defineEmits<{
  openPage: [id: string]
  openTopic: [id: string]
  openCanvas: []
  openSettings: []
}>()

const lib = useLibrary()
const ws = useWorkspace()
const { openTopicId } = useTopicView()

function readCollapsed() {
  try {
    return localStorage.getItem('bc.sidebarCollapsed') === '1'
  } catch {
    return false
  }
}
const collapsed = ref(readCollapsed())
watch(collapsed, (v) => {
  try {
    localStorage.setItem('bc.sidebarCollapsed', v ? '1' : '0')
  } catch {}
})

const query = ref('')
const searchEl = ref<HTMLInputElement | null>(null)
const results = computed(() => lib.search(query.value))

// ---------- Topics ----------
const topicList = computed(() =>
  [...ws.topics.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
)
const creatingTopic = ref(false)
const newTopicName = ref('')
const newTopicEl = ref<HTMLInputElement | null>(null)

async function beginCreateTopic() {
  creatingTopic.value = true
  await nextTick()
  newTopicEl.value?.focus()
}

function commitTopic() {
  const t = ws.createTopic(newTopicName.value)
  newTopicName.value = ''
  creatingTopic.value = false
  if (t) emit('openTopic', t.id)
}

function cancelTopic() {
  creatingTopic.value = false
  newTopicName.value = ''
}

function topicCount(id: string) {
  return ws.capturesForTopic(id).length
}

async function focusSearch() {
  collapsed.value = false
  await nextTick()
  searchEl.value?.focus()
}

/** Pages with captures still syncing (or failed), for the subtle dots in the tree. */
const syncStatus = computed(() => {
  const m = new Map<string, 'pending' | 'failed'>()
  for (const c of ws.captures.values()) {
    const pageId = c.knowledgePageId // the page it was saved to; unknown until first sync otherwise
    if (!pageId) continue
    const r = syncService.state.records.get(c.id)
    if (!r || r.status === 'synced') continue
    if (r.status === 'failed') m.set(pageId, 'failed')
    else if (!m.has(pageId)) m.set(pageId, 'pending')
  }
  return m
})

const state = computed(() => {
  if (!lib.connected) return 'disconnected'
  if (!lib.libraryId) return 'no-library'
  if (!lib.ready || (lib.refreshing && !lib.pages.size)) return 'loading'
  if (!lib.pages.size) return lib.error || lib.offline ? 'unavailable' : 'empty'
  return 'ok'
})
</script>

<template>
  <aside class="sidebar" :class="{ collapsed }" aria-label="Knowledge">
    <!-- Icon-only rail -->
    <template v-if="collapsed">
      <button class="rail" title="Expand sidebar" @click="collapsed = false">
        <svg viewBox="0 0 16 16"><path d="M2.5 3.5h11M2.5 8h11M2.5 12.5h11" /></svg>
      </button>
      <button class="rail" title="Search" @click="focusSearch">
        <svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5l3 3" /></svg>
      </button>
      <button class="rail" title="Library" @click="collapsed = false"><KnowledgeIcon kind="library" /></button>
      <button class="rail" title="Topics" @click="collapsed = false">
        <svg viewBox="0 0 16 16"><path d="M2.5 3.5h4l1.5 1.5h5.5v7.5h-11z" /></svg>
      </button>
      <button class="rail" :class="{ on: !lib.openPageId }" title="Canvas" @click="emit('openCanvas')">
        <svg viewBox="0 0 16 16"><rect x="2" y="2" width="5" height="6" rx="1" /><rect x="9" y="2" width="5" height="4" rx="1" /><rect x="9" y="8" width="5" height="6" rx="1" /><rect x="2" y="10" width="5" height="4" rx="1" /></svg>
      </button>
      <span class="spacer" />
      <button class="rail" title="Settings" @click="emit('openSettings')">
        <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.2" /><path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6L5 5M11 11l1.4 1.4M3.6 12.4L5 11M11 5l1.4-1.4" /></svg>
      </button>
    </template>

    <template v-else>
      <header class="head">
        <strong>Knowledge</strong>
        <button class="icon-btn" title="Collapse sidebar" @click="collapsed = true">
          <svg viewBox="0 0 16 16"><path d="M10 3.5L5.5 8 10 12.5" /></svg>
        </button>
      </header>

      <div class="search">
        <svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5l3 3" /></svg>
        <input ref="searchEl" v-model="query" type="search" placeholder="Search titles" aria-label="Search page titles" @keydown.esc="query = ''" />
      </div>

      <!-- Background refresh status: never blocks what's already shown -->
      <div v-if="lib.offline && lib.pages.size" class="status">Offline — showing cached knowledge</div>
      <div v-else-if="lib.error" class="status status--error">
        <span>Couldn't refresh Notion. Showing cached knowledge.</span>
        <button @click="lib.refresh()">Retry</button>
      </div>

      <nav class="scroll">
        <!-- Search results -->
        <section v-if="query.trim()">
          <h3>Results</h3>
          <ul>
            <li v-for="p in results" :key="p.id">
              <div class="row" :class="{ active: lib.openPageId === p.id }" @click="emit('openPage', p.id)">
                <KnowledgeIcon :icon="p.icon" kind="page" />
                <span class="label">{{ p.title }}</span>
              </div>
            </li>
          </ul>
          <p v-if="!results.length" class="muted pad">No page titles match.</p>
        </section>

        <template v-else>
          <section>
            <h3>
              <span class="lib-title">{{ lib.libraryTitle ?? 'Library' }}</span>
              <button
                v-if="lib.libraryId"
                class="icon-btn small"
                :class="{ spinning: lib.refreshing }"
                :title="lib.refreshing ? 'Refreshing…' : 'Refresh from Notion'"
                :disabled="lib.refreshing"
                @click="lib.refresh({ full: true })"
              >
                <svg viewBox="0 0 16 16"><path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v2.5h-2.5" /></svg>
              </button>
            </h3>

            <div v-if="state === 'disconnected'" class="empty">
              <p>Connect Notion to browse your knowledge here.</p>
              <button class="primary" @click="emit('openSettings')">Connect Notion</button>
            </div>
            <div v-else-if="state === 'no-library'" class="empty">
              <p>No Knowledge Library selected.</p>
              <button class="primary" @click="emit('openSettings')">Choose Library</button>
            </div>
            <ul v-else-if="state === 'loading'" class="skeleton" aria-label="Loading library">
              <li v-for="i in 7" :key="i" :style="{ width: `calc(${50 + ((i * 37) % 35)}% - 42px)` }" />
            </ul>
            <div v-else-if="state === 'empty'" class="empty"><p>This library has no pages yet.</p></div>
            <div v-else-if="state === 'unavailable'" class="empty">
              <p>{{ lib.offline ? 'Offline, and this library isn’t cached yet.' : lib.error }}</p>
              <button @click="lib.refresh({ full: true })">Retry</button>
            </div>
            <ul v-else role="tree" class="tree">
              <KnowledgeTreeNode
                v-for="n in lib.rootNodes"
                :key="lib.nodeKey(n)"
                :node="n"
                :depth="0"
                :sync-status="syncStatus"
                @open="emit('openPage', $event)"
              />
            </ul>
          </section>

          <section>
            <h3>
              Topics
              <button class="icon-btn small" title="New topic" @click="beginCreateTopic">
                <svg viewBox="0 0 16 16"><path d="M8 3v10M3 8h10" /></svg>
              </button>
            </h3>
            <form v-if="creatingTopic" class="topic-new" @submit.prevent="commitTopic">
              <input
                ref="newTopicEl"
                v-model="newTopicName"
                type="text"
                placeholder="Topic name"
                aria-label="New topic name"
                @keydown.esc="cancelTopic"
              />
              <button type="submit" :disabled="!newTopicName.trim()">Add</button>
            </form>
            <ul v-if="topicList.length">
              <li v-for="t in topicList" :key="t.id">
                <div class="row" :class="{ active: openTopicId === t.id }" @click="emit('openTopic', t.id)">
                  <svg class="glyph" viewBox="0 0 16 16"><path d="M2.5 3.5h4l1.5 1.5h5.5v7.5h-11z" /></svg>
                  <span class="label">{{ t.name }}</span>
                  <span class="count">{{ topicCount(t.id) }}</span>
                </div>
              </li>
            </ul>
            <p v-else-if="!creatingTopic" class="muted pad">No topics yet. Group captures by subject.</p>
          </section>

          <section v-if="lib.recentPages.length">
            <h3>Recent</h3>
            <ul>
              <li v-for="r in lib.recentPages" :key="r.pageId">
                <div class="row" :class="{ active: lib.openPageId === r.pageId }" @click="emit('openPage', r.pageId)">
                  <KnowledgeIcon :icon="r.icon" kind="page" />
                  <span class="label">{{ r.title }}</span>
                </div>
              </li>
            </ul>
          </section>

          <section>
            <h3>Canvas</h3>
            <div class="row" :class="{ active: !lib.openPageId }" @click="emit('openCanvas')">
              <svg class="glyph" viewBox="0 0 16 16"><rect x="2" y="2" width="5" height="6" rx="1" /><rect x="9" y="2" width="5" height="4" rx="1" /><rect x="9" y="8" width="5" height="6" rx="1" /><rect x="2" y="10" width="5" height="4" rx="1" /></svg>
              <span class="label">{{ ws.canvas?.name ?? 'Canvas' }}</span>
            </div>
          </section>
        </template>
      </nav>

      <footer class="foot">
        <button class="row foot-btn" @click="emit('openSettings')">
          <svg class="glyph" viewBox="0 0 16 16"><circle cx="8" cy="8" r="2.2" /><path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6L5 5M11 11l1.4 1.4M3.6 12.4L5 11M11 5l1.4-1.4" /></svg>
          <span class="label">Settings</span>
        </button>
      </footer>
    </template>
  </aside>
</template>

<style scoped>
.sidebar {
  flex: none;
  display: flex;
  flex-direction: column;
  width: 264px;
  height: 100%;
  background: var(--surface);
  border-left: 1px solid var(--border);
  z-index: 32; /* above the canvas toolbar, below a full-screen window */
}
/* Collapsed: a floating rail in the left corner, below the canvas toolbar.
   It leaves the flex flow so the canvas keeps its full width. */
.sidebar.collapsed {
  position: absolute;
  top: 64px;
  right: 12px;
  bottom: 12px;
  width: 52px;
  height: auto;
  align-items: center;
  padding: 10px 0;
  gap: 4px;
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: var(--shadow-md);
  overflow: hidden;
}
svg {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.3;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.rail {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--text-2);
  cursor: pointer;
}
.rail svg {
  width: 17px;
  height: 17px;
}
.rail:hover,
.rail.on {
  background: var(--hover);
  color: var(--text);
}
.spacer {
  flex: 1;
}
.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 50px;
  padding: 0 10px 0 16px;
  flex: none;
}
.head strong {
  font-size: 14px;
  letter-spacing: -0.01em;
}
.icon-btn {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: none;
  color: var(--text-3);
  cursor: pointer;
}
.icon-btn svg {
  width: 15px;
  height: 15px;
}
.icon-btn:hover:not(:disabled) {
  background: var(--hover);
  color: var(--text);
}
.icon-btn.small {
  width: 20px;
  height: 20px;
}
.icon-btn.small svg {
  width: 13px;
  height: 13px;
}
.icon-btn.spinning svg {
  animation: spin 0.9s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.search {
  position: relative;
  margin: 0 10px 8px;
  flex: none;
}
.search svg {
  position: absolute;
  left: 9px;
  top: 50%;
  width: 14px;
  height: 14px;
  margin-top: -7px;
  color: var(--text-3);
}
.search input {
  width: 100%;
  height: 30px;
  padding: 0 8px 0 29px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface-2);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  outline: none;
}
.search input:focus {
  border-color: var(--accent);
}
.status {
  margin: 0 10px 8px;
  padding: 6px 9px;
  border-radius: 7px;
  background: var(--hover);
  color: var(--text-2);
  font-size: 11.5px;
  line-height: 1.4;
  flex: none;
}
.status--error {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--danger);
}
.status--error button {
  flex: none;
  padding: 2px 8px;
  border: 1px solid currentColor;
  border-radius: 5px;
  background: none;
  color: inherit;
  font-size: 11px;
  cursor: pointer;
}
.scroll {
  flex: 1;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  padding: 0 6px 12px;
}
section + section {
  margin-top: 14px;
}
h3 {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  height: 24px;
  margin: 0;
  padding: 0 6px 0 10px;
  color: var(--text-3);
  font-size: 10.5px;
  font-weight: 650;
  letter-spacing: 0.07em;
  text-transform: uppercase;
}
.lib-title {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
ul {
  list-style: none;
  margin: 0;
  padding: 0;
}
.row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  height: 28px;
  padding: 0 8px 0 10px;
  border: 0;
  border-radius: 6px;
  background: none;
  color: var(--text-2);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.row:hover {
  background: var(--hover);
  color: var(--text);
}
.row.active {
  background: var(--accent-soft);
  color: var(--text);
}
.label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.count {
  flex: none;
  min-width: 16px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--hover);
  color: var(--text-3);
  font-size: 10.5px;
  line-height: 16px;
  text-align: center;
}
.topic-new {
  display: flex;
  gap: 6px;
  padding: 2px 6px 6px;
}
.topic-new input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--accent);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
  outline: none;
}
.topic-new button {
  flex: none;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.topic-new button:disabled {
  opacity: 0.5;
  cursor: default;
}
.glyph {
  flex: none;
  width: 15px;
  height: 15px;
  margin: 0 1.5px;
  opacity: 0.75;
}
.empty {
  padding: 10px 12px;
  color: var(--text-2);
  font-size: 12.5px;
  line-height: 1.45;
}
.empty p {
  margin: 0 0 10px;
}
.empty button {
  padding: 5px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
.empty button.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}
.muted {
  color: var(--text-3);
  font-size: 12px;
}
.pad {
  padding: 4px 10px;
  margin: 0;
}
.skeleton li {
  height: 12px;
  margin: 10px 10px 10px 32px;
  border-radius: 4px;
  background: linear-gradient(90deg, var(--hover) 0%, var(--border) 50%, var(--hover) 100%) 0 0 / 200% 100%;
  animation: shimmer 1.4s linear infinite;
}
@keyframes shimmer {
  to {
    background-position: -200% 0;
  }
}
.foot {
  flex: none;
  padding: 6px;
  border-top: 1px solid var(--border);
}
</style>
