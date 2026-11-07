<script setup lang="ts">
import { computed, ref } from 'vue'
import { useWorkspace } from '../../stores/workspace'
import { syncService } from '../../sync/syncService'
import type { Capture } from '../../knowledge/models'
import { formatTime } from './url'
import { captureTime, savedCaptures } from './saved'
import { isProcessing, momentQueue } from './momentQueue'
import { useLibrary } from '../../knowledge/library'

const props = defineProps<{ captures: Capture[]; sourceId?: string }>()
const emit = defineEmits<{ seek: [seconds: number] }>()

const ws = useWorkspace()
const editingId = ref<string | null>(null)
const draft = ref('')

const saved = computed(() => savedCaptures(props.captures))

// ---------- Where this video's notes are stored ----------
const lib = useLibrary()
const storage = computed(() => {
  const conn = syncService.state.connections.get('notion')
  const database = conn?.destinations?.youtube
  let synced = 0
  let failed = 0
  let processing = 0
  let waiting = 0
  let pageUrl: string | undefined
  for (const c of props.captures) {
    if (isProcessing(c)) {
      processing++
      continue
    }
    const r = syncService.state.records.get(c.id)
    if (r?.status === 'synced') {
      synced++
      // A block link is "<page url>#<block id>"; the part before # is the video's page.
      pageUrl ??= r.externalUrl?.split('#')[0]
    } else if (r?.status === 'failed') failed++
    else waiting++
  }
  const source = props.sourceId ? ws.sources.get(props.sourceId) : undefined
  const page = source?.knowledgePageId ? lib.pages.get(source.knowledgePageId) : undefined
  return {
    local: props.captures.length,
    notion: !conn ? 'disconnected' : !database ? 'no-database' : 'ready',
    databaseTitle: database?.title,
    pageTitle: page?.title ?? source?.name,
    pageUrl: page?.url ?? pageUrl,
    synced,
    failed,
    processing,
    waiting,
  }
})

function notionLink(c: Capture) {
  const r = syncService.state.records.get(c.id)
  return r?.status === 'synced' ? r.externalUrl : undefined
}

function at(c: Capture) {
  return captureTime(c)
}

function label(c: Capture) {
  if (c.captureMode === 'moment') return 'Moment'
  if (c.captureMode === 'selection') return 'Selection'
  return 'Transcript'
}

/** Moments cover a look-back window; show its span so the tap time is visible too. */
function timeLabel(c: Capture) {
  const start = formatTime(at(c))
  if (c.captureMode !== 'moment' || c.locator.kind !== 'youtube' || c.locator.endTime == null) return start
  const end = formatTime(c.locator.endTime)
  return end === start ? start : `${start}–${end}`
}

function processingLabel(c: Capture) {
  const p = c.processing
  if (!p) return null
  if (p.status === 'running') return 'Finding the point…'
  if (p.status === 'pending') return p.attempts ? 'Waiting to retry…' : 'Queued…'
  if (p.status === 'failed') return 'Not processed'
  return null
}

/** The words behind a processed moment's point, when they differ from it. */
function quoteOf(c: Capture) {
  if (c.processing?.status !== 'done' || !c.originalText) return null
  return c.originalText.trim() === c.text.trim() ? null : c.originalText
}

function syncLabel(c: Capture) {
  if (isProcessing(c)) return 'Not synced yet'
  const r = syncService.state.records.get(c.id)
  if (!r) return 'Local only'
  if (r.status === 'failed') return 'Sync failed'
  if (r.status === 'synced') return 'In Notion'
  return 'Syncing…'
}

function startEdit(c: Capture) {
  editingId.value = c.id
  draft.value = c.text
}

function cancelEdit() {
  editingId.value = null
  draft.value = ''
}

async function saveEdit(c: Capture) {
  const text = draft.value.trim()
  if (!text || text === c.text) {
    cancelEdit()
    return
  }
  ws.updateCaptureText(c.id, text)
  await syncService.resync(c.id)
  cancelEdit()
}

function remove(c: Capture) {
  void ws.deleteCapture(c.id)
}
</script>

<template>
  <div class="sp" data-scrollable>
    <section class="sp__where" aria-label="Where this video's notes are stored">
      <h4>Where this video's notes go</h4>
      <div class="sp__where-row">
        <span class="sp__where-label">On this computer</span>
        <span>
          {{ storage.local }} note{{ storage.local === 1 ? '' : 's' }} saved in BrainCache
          <small>(this browser's local database; works offline)</small>
        </span>
      </div>
      <div class="sp__where-row">
        <span class="sp__where-label">In Notion</span>
        <span v-if="storage.notion === 'disconnected'" class="warn">
          Not connected. Connect Notion in Settings (sidebar) to sync these notes.
        </span>
        <span v-else-if="storage.notion === 'no-database'" class="warn">
          No Videos database chosen. Pick one in Settings → Notion.
        </span>
        <span v-else>
          <b>{{ storage.databaseTitle }}</b> › <b>{{ storage.pageTitle }}</b>
          <a v-if="storage.pageUrl" class="sp__where-link" :href="storage.pageUrl" target="_blank" rel="noreferrer">Open page ↗</a>
          <small v-else>(the page is created when the first note syncs)</small>
          <small class="sp__where-counts">
            {{ storage.synced }} in Notion<template v-if="storage.processing"> · {{ storage.processing }} processing</template><template v-if="storage.waiting"> · {{ storage.waiting }} waiting to sync</template><template v-if="storage.failed"> · <span class="warn">{{ storage.failed }} failed</span></template>
          </small>
        </span>
      </div>
    </section>

    <div v-if="!saved.length" class="sp__state">
      <span class="sp__state-icon" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="16" height="16">
          <path d="M4 2.5h8v11L8 10.6 4 13.5z" />
        </svg>
      </span>
      <strong>No saved moments yet</strong>
      <p>
        Use <b>Store moment</b> while watching, or select transcript text to save a precise
        passage.
      </p>
    </div>

    <ul v-else class="sp__list">
      <li v-for="c in saved" :key="c.id" class="sp__item">
        <div class="sp__head">
          <button
            class="sp__time"
            :title="`Seek to ${formatTime(at(c))}`"
            :aria-label="`Seek to ${formatTime(at(c))}`"
            @click="emit('seek', at(c))"
          >
            {{ timeLabel(c) }}
          </button>
          <span class="sp__kind">{{ label(c) }}</span>
          <a
            v-if="notionLink(c)"
            class="sp__sync sp__sync--link"
            :href="notionLink(c)"
            target="_blank"
            rel="noreferrer"
            title="Open this note in Notion"
          >
            In Notion ↗
          </a>
          <span v-else class="sp__sync" :class="{ failed: syncLabel(c) === 'Sync failed' }">
            {{ syncLabel(c) }}
          </span>
        </div>

        <template v-if="editingId === c.id">
          <textarea v-model="draft" class="sp__edit" rows="3" aria-label="Edit saved moment" />
          <div class="sp__actions">
            <button class="sp__btn sp__btn--primary" :disabled="!draft.trim()" @click="saveEdit(c)">
              Save
            </button>
            <button class="sp__btn" @click="cancelEdit">Cancel</button>
          </div>
        </template>
        <template v-else>
          <p v-if="processingLabel(c)" class="sp__proc" :class="{ failed: c.processing?.status === 'failed', busy: isProcessing(c) }">
            {{ processingLabel(c) }}
            <span v-if="c.processing?.error" class="sp__proc-why">· {{ c.processing.error }}</span>
          </p>
          <p v-if="!isProcessing(c)" class="sp__text" :class="{ muted: c.transcriptUnavailable }">
            {{ c.transcriptUnavailable ? 'Transcript unavailable' : c.text }}
          </p>
          <blockquote v-if="quoteOf(c)" class="sp__quote">
            “{{ quoteOf(c) }}”
            <span>{{ c.locator.kind === 'youtube' && c.locator.aiTranscript ? 'AI-transcribed from the video' : 'from the captions' }}</span>
          </blockquote>
          <div class="sp__actions">
            <button v-if="c.processing?.status === 'failed'" class="sp__btn sp__btn--primary" @click="momentQueue.reprocess(c.id)">
              Re-process
            </button>
            <button v-if="!isProcessing(c)" class="sp__btn" @click="startEdit(c)">Edit</button>
            <button class="sp__btn sp__btn--ghost" @click="remove(c)">Delete</button>
          </div>
        </template>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.sp {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-3) var(--space-4) var(--space-6);
  color: var(--text);
  font-size: var(--text-small);
  line-height: 1.55;
}
.sp__state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-6) var(--space-4);
  color: var(--text-2);
  text-align: center;
}
.sp__state-icon {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  background: var(--accent-soft);
  color: var(--accent);
}
.sp__state-icon svg {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.2;
  stroke-linejoin: round;
}
.sp__state strong {
  color: var(--text);
  font-size: 13.5px;
  font-weight: 600;
}
.sp__state p {
  max-width: 420px;
  margin: 0;
  font-size: var(--text-caption);
  line-height: 1.5;
}
.sp__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.sp__item {
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-large);
  background: var(--surface);
}
.sp__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: 6px;
}
.sp__time {
  flex: none;
  padding: 1px 7px;
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  background: var(--surface-2);
  color: var(--accent);
  font: inherit;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.sp__time:hover {
  border-color: var(--accent);
}
.sp__kind {
  flex: none;
  color: var(--text-3);
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.sp__where {
  margin-bottom: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  background: var(--surface-2);
  font-size: var(--text-caption);
}
.sp__where h4 {
  margin: 0 0 var(--space-1);
  color: var(--text-3);
  font-size: 10.5px;
  font-weight: 650;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.sp__where-row {
  display: grid;
  grid-template-columns: 112px 1fr;
  gap: var(--space-2);
  padding: 3px 0;
  overflow-wrap: anywhere;
}
.sp__where-label {
  color: var(--text-3);
}
.sp__where small {
  color: var(--text-3);
}
.sp__where-row small {
  margin-left: var(--space-1);
}
.sp__where-counts {
  display: block;
  margin-top: 2px;
  margin-left: 0 !important;
}
.sp__where-link {
  margin-left: var(--space-1);
  color: var(--accent);
  white-space: nowrap;
}
.sp__where .warn {
  color: var(--warn);
}
.sp__sync--link {
  color: var(--accent);
  text-decoration: none;
}
.sp__sync--link:hover {
  text-decoration: underline;
}
.sp__sync {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--text-3);
  font-size: 11px;
  text-align: right;
}
.sp__sync.failed {
  color: var(--danger);
}
.sp__proc {
  margin: 0 0 var(--space-1);
  color: var(--text-3);
  font-size: var(--text-caption);
}
.sp__proc.busy {
  color: var(--accent);
}
.sp__proc.failed {
  color: var(--warn);
}
.sp__proc-why {
  color: var(--text-3);
}
.sp__quote {
  margin: 0 0 var(--space-2);
  padding-left: var(--space-2);
  border-left: 2px solid var(--border-strong);
  color: var(--text-2);
  font-size: var(--text-caption);
  font-style: italic;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.sp__quote span {
  display: block;
  margin-top: 2px;
  color: var(--text-3);
  font-style: normal;
}
.sp__text {
  margin: 0 0 var(--space-2);
  font-size: var(--text-small);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.sp__text.muted {
  color: var(--text-3);
  font-style: italic;
}
.sp__edit {
  width: 100%;
  min-height: 72px;
  resize: vertical;
  padding: var(--space-2);
  border: 1px solid var(--accent);
  border-radius: var(--radius-medium);
  background: var(--surface-2);
  color: var(--text);
  font: inherit;
  font-size: var(--text-small);
  line-height: 1.55;
}
.sp__actions {
  display: flex;
  gap: var(--space-2);
}
.sp__btn {
  height: 26px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.sp__btn:hover:not(:disabled) {
  border-color: var(--border-strong);
  background: var(--hover);
}
.sp__btn--primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-text);
}
.sp__btn--primary:hover:not(:disabled) {
  background: var(--accent-strong);
}
.sp__btn--ghost {
  color: var(--text-2);
}
.sp__btn:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
