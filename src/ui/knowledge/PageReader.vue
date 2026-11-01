<script setup lang="ts">
import { computed } from 'vue'
import { useLibrary } from '../../knowledge/library'
import { useWorkspace } from '../../stores/workspace'
import { syncService } from '../../sync/syncService'
import type { Capture, ID } from '../../knowledge/models'
import { formatTime } from '../../sources/youtube/url'
import KnowledgeBlocks from './KnowledgeBlocks.vue'
import KnowledgeIcon from './KnowledgeIcon.vue'

const emit = defineEmits<{
  back: []
  openPage: [id: string, title?: string]
  openOnCanvas: [objectId: ID]
  jump: [capture: Capture]
}>()

const lib = useLibrary()
const ws = useWorkspace()

const meta = computed(() => lib.openPageMeta)
const blocks = computed(() => (lib.content?.pageId === lib.openPageId ? lib.content.blocks : null))

/** Notion block id → the capture it was synced from (for jump-to-source links). */
const capturesByBlock = computed(() => {
  const m = new Map<string, Capture>()
  for (const c of ws.captures.values()) {
    const r = syncService.state.records.get(c.id)
    if (r?.status === 'synced' && r.externalId) m.set(r.externalId, c)
  }
  return m
})

/**
 * A capture belongs to the page it was saved to. One made with no chosen page
 * goes to its PDF's own page, which this is if Notion links it to that source.
 * (Never match on the source's *current* target: that would re-file old captures.)
 */
function belongsHere(c: Capture) {
  const id = lib.openPageId
  if (!id) return false
  if (c.knowledgePageId) return c.knowledgePageId === id
  return !!meta.value?.linkedSourceId && c.sourceId === meta.value.linkedSourceId
}

/** Captured locally, not in Notion yet: shown right away, before any sync. */
const pending = computed(() =>
  [...ws.captures.values()]
    .filter((c) => belongsHere(c) && syncService.state.records.get(c.id)?.status !== 'synced')
    .sort((a, b) => a.createdAt - b.createdAt),
)

function syncLabel(c: Capture) {
  const r = syncService.state.records.get(c.id)
  if (!r) return 'Local only'
  if (r.status === 'failed') return 'Sync failed'
  return 'Syncing'
}

/** The PDF on the canvas this page holds knowledge from, if any. */
const canvasObject = computed(() => {
  const id = lib.openPageId
  if (!id) return null
  const sourceIds = new Set<ID>()
  if (meta.value?.linkedSourceId) sourceIds.add(meta.value.linkedSourceId)
  for (const s of ws.sources.values()) if (s.knowledgePageId === id) sourceIds.add(s.id)
  for (const c of ws.captures.values()) if (c.knowledgePageId === id) sourceIds.add(c.sourceId)
  for (const o of ws.objects.values()) if (o.type === 'pdf' && sourceIds.has(o.data.sourceId)) return o
  return null
})

const notice = computed(() => {
  if (lib.contentLoading && blocks.value) return { kind: 'info', text: 'Checking Notion for changes…' }
  if (lib.contentStale) return { kind: lib.offline ? 'info' : 'warn', text: lib.offline ? 'Offline — showing the cached copy' : 'Couldn’t refresh — showing the cached copy' }
  return null
})
</script>

<template>
  <article class="reader" aria-live="polite">
    <header class="bar">
      <button class="back" title="Back (Esc)" @click="emit('back')">
        <svg viewBox="0 0 16 16"><path d="M10 3.5L5.5 8 10 12.5" /></svg>
        Back
      </button>
      <div class="crumb">
        <KnowledgeIcon :icon="meta?.icon" kind="page" />
        <span>{{ meta?.title }}</span>
      </div>
      <div class="actions">
        <button v-if="canvasObject" @click="emit('openOnCanvas', canvasObject.id)">Open on canvas</button>
        <a v-if="meta?.url" :href="meta.url" target="_blank" rel="noreferrer noopener">Open in Notion ↗</a>
      </div>
    </header>

    <div class="scroll">
      <div class="page">
        <div v-if="notice" class="notice" :class="notice.kind">
          <span>{{ notice.text }}</span>
          <button v-if="notice.kind === 'warn'" @click="lib.reloadOpenPage()">Retry</button>
        </div>

        <h1 class="title">
          <KnowledgeIcon v-if="meta?.icon" :icon="meta.icon" class="title-icon" />
          <span class="title-text">{{ meta?.title }}</span>
        </h1>

        <div v-if="!blocks && lib.contentLoading" class="skeleton" aria-label="Loading page">
          <div v-for="i in 8" :key="i" :style="{ width: `${60 + ((i * 29) % 38)}%` }" />
        </div>
        <div v-else-if="!blocks && lib.contentError" class="state">
          <p>{{ lib.contentError }}</p>
          <button @click="lib.reloadOpenPage()">Retry</button>
        </div>
        <template v-else-if="blocks">
          <KnowledgeBlocks
            :blocks="blocks"
            :captures="capturesByBlock"
            @open-page="(id, t) => emit('openPage', `notion:${id}`, t)"
            @load-children="lib.loadBlockChildren($event)"
            @jump="emit('jump', $event)"
          />
          <p v-if="!blocks.length && !pending.length" class="muted">This page is empty.</p>
        </template>

        <section v-if="pending.length" class="pending">
          <h4>Captured here · not in Notion yet</h4>
          <ul>
            <li v-for="c in pending" :key="c.id">
              <span>{{ c.text }}</span>
              <button class="jump" :title="`Show in ${c.sourceName}`" @click="emit('jump', c)">
                ↗ {{ c.locator.kind === 'pdf' ? `p. ${c.locator.page}` : c.locator.kind === 'youtube' ? (c.locator.untimed ? 'no timestamp' : formatTime(c.locator.startTime)) : 'source' }}
              </button>
              <span class="sync" :class="{ failed: syncLabel(c) === 'Sync failed' }">{{ syncLabel(c) }}</span>
            </li>
          </ul>
        </section>
      </div>
    </div>
  </article>
</template>

<style scoped>
.reader {
  position: absolute;
  inset: 0;
  z-index: 31;
  display: flex;
  flex-direction: column;
  background: var(--surface);
}
.bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
  height: 50px;
  padding: 0 14px 0 8px;
  border-bottom: 1px solid var(--border);
}
svg {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.back {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  padding: 0 10px 0 6px;
  border: 0;
  border-radius: 7px;
  background: none;
  color: var(--text-2);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.back svg {
  width: 15px;
  height: 15px;
}
.back:hover {
  background: var(--hover);
  color: var(--text);
}
.crumb {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 550;
}
.crumb span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.actions {
  display: flex;
  gap: 6px;
}
.actions button,
.actions a {
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
  line-height: 26px;
  text-decoration: none;
  white-space: nowrap;
  cursor: pointer;
}
.actions button:hover,
.actions a:hover {
  border-color: var(--border-strong);
  background: var(--hover);
}
.scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.page {
  max-width: 720px;
  margin: 0 auto;
  padding: 32px 28px 80px;
  font-size: 15.5px;
  color: var(--text);
}
.title {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 18px;
  font-size: 2em;
  line-height: 1.2;
  letter-spacing: -0.02em;
}
.title-text {
  min-width: 0;
  overflow-wrap: anywhere;
}
.title-icon {
  width: 32px;
  height: 32px;
}
.title-icon :deep(.kicon__emoji) {
  font-size: 28px;
}
.title-icon :deep(img) {
  width: 30px;
  height: 30px;
}
.notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 18px;
  padding: 7px 12px;
  border-radius: 8px;
  background: var(--hover);
  color: var(--text-2);
  font-size: 12.5px;
}
.notice.warn {
  color: var(--warn);
}
.notice button,
.state button {
  padding: 3px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.state {
  padding: 24px 0;
  color: var(--text-2);
}
.skeleton div {
  height: 14px;
  margin: 14px 0;
  border-radius: 4px;
  background: linear-gradient(90deg, var(--hover) 0%, var(--border) 50%, var(--hover) 100%) 0 0 / 200% 100%;
  animation: shimmer 1.4s linear infinite;
}
@keyframes shimmer {
  to {
    background-position: -200% 0;
  }
}
.muted {
  color: var(--text-3);
}
.pending {
  margin-top: 28px;
  padding-top: 14px;
  border-top: 1px dashed var(--border-strong);
}
.pending h4 {
  margin: 0 0 8px;
  color: var(--text-3);
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.pending ul {
  margin: 0;
  padding-left: 1.4em;
  line-height: 1.6;
}
.pending li {
  margin: 0.25em 0;
}
.pending li::marker {
  color: var(--warn);
}
.jump {
  margin-left: 6px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--accent);
  font-size: 11px;
  line-height: 18px;
  cursor: pointer;
}
.sync {
  margin-left: 6px;
  color: var(--warn);
  font-size: 11px;
}
.sync.failed {
  color: var(--danger);
}
</style>
