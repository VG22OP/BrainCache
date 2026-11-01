<script setup lang="ts">
import { computed, ref } from 'vue'
import { useWorkspace } from '../../stores/workspace'
import { syncService } from '../../sync/syncService'
import type { Capture } from '../../knowledge/models'
import { formatTime } from './url'
import { captureTime, savedCaptures } from './saved'

const props = defineProps<{ captures: Capture[] }>()
const emit = defineEmits<{ seek: [seconds: number] }>()

const ws = useWorkspace()
const editingId = ref<string | null>(null)
const draft = ref('')

const saved = computed(() => savedCaptures(props.captures))

function at(c: Capture) {
  return captureTime(c)
}

function label(c: Capture) {
  if (c.captureMode === 'moment') return 'Moment'
  if (c.captureMode === 'selection') return 'Selection'
  return 'Transcript'
}

function syncLabel(c: Capture) {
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
            {{ formatTime(at(c)) }}
          </button>
          <span class="sp__kind">{{ label(c) }}</span>
          <span class="sp__sync" :class="{ failed: syncLabel(c) === 'Sync failed' }">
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
          <p class="sp__text" :class="{ muted: c.transcriptUnavailable }">
            {{ c.transcriptUnavailable ? 'Transcript unavailable' : c.text }}
          </p>
          <div class="sp__actions">
            <button class="sp__btn" @click="startEdit(c)">Edit</button>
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
