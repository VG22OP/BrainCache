<script setup lang="ts">
import { computed } from 'vue'
import type { NoteObject } from '../knowledge/models'
import { useWorkspace } from '../stores/workspace'
import { useNotesMode } from '../capture/notesMode'
import { syncService } from '../sync/syncService'
import { formatTime } from '../sources/youtube/url'

defineOptions({ inheritAttrs: false })
const props = defineProps<{ object: NoteObject; suspended: boolean; fullscreen?: boolean }>()

const ws = useWorkspace()
const notes = useNotesMode()

const capture = computed(() => (props.object.data.captureId ? ws.captures.get(props.object.data.captureId) : undefined))
const sync = computed(() => (capture.value ? syncService.state.records.get(capture.value.id) : undefined))

const syncLabel = computed(() => {
  const s = sync.value
  if (!s) return { cls: 'local', text: 'Local', title: 'Saved locally. Connect Notion to sync.' }
  if (s.status === 'synced') return { cls: 'synced', text: 'Synced', title: 'Synced to Notion' }
  if (s.status === 'failed') return { cls: 'failed', text: 'Sync failed', title: s.lastError ?? 'Sync failed — click to retry' }
  return {
    cls: 'pending',
    text: s.status === 'syncing' ? 'Syncing' : 'Queued',
    title: s.lastError ? `Will retry: ${s.lastError}` : 'Queued for Notion',
  }
})

function reveal() {
  const c = capture.value
  if (c) notes.revealCapture(c.sourceId, c.locator)
}

let textTimer: number | undefined
function onInput(e: Event) {
  const v = (e.target as HTMLTextAreaElement).value
  clearTimeout(textTimer)
  textTimer = window.setTimeout(() => ws.updateNoteText(props.object.id, v), 300)
}
</script>

<template>
  <div class="note" :class="{ 'note--capture': capture }">
    <template v-if="capture">
      <blockquote class="note__quote" data-scrollable>{{ capture.text }}</blockquote>
      <footer class="note__footer" @pointerdown.stop>
        <button
          class="note__source"
          :title="`Show in ${capture.sourceName}`"
          @click="reveal"
        >
          <span class="note__source-name">{{ capture.sourceName }}</span>
          <span v-if="capture.locator.kind === 'pdf'">p. {{ capture.locator.page }}</span>
          <span v-else-if="capture.locator.kind === 'youtube'" class="note__time">
            {{ capture.locator.untimed ? 'no timestamp' : formatTime(capture.locator.startTime) }}
          </span>
        </button>
        <a
          v-if="sync?.status === 'synced' && sync.externalUrl"
          class="sync sync--synced"
          :href="sync.externalUrl"
          target="_blank"
          rel="noreferrer"
          :title="syncLabel.title"
        >{{ syncLabel.text }} ↗</a>
        <button
          v-else
          class="sync"
          :class="`sync--${syncLabel.cls}`"
          :title="syncLabel.title"
          :disabled="sync?.status !== 'failed'"
          @click="syncService.retry(capture.id)"
        >
          {{ syncLabel.text }}
        </button>
      </footer>
    </template>
    <textarea
      v-else
      class="note__text"
      data-scrollable
      placeholder="Write a note…"
      :value="object.data.text"
      @input="onInput"
      @pointerdown.stop
    />
  </div>
</template>

<style scoped>
.note {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  background: var(--note-bg);
}
.note__quote {
  flex: 1;
  margin: 0;
  padding: 12px 14px 8px 16px;
  overflow: auto;
  font-size: 14px;
  line-height: 1.45;
  color: var(--text);
  border-left: 3px solid var(--accent);
  margin: 10px 10px 0 10px;
  padding-left: 10px;
  white-space: pre-wrap;
  user-select: text;
}
.note__footer {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
}
.note__source {
  display: flex;
  min-width: 0;
  gap: 6px;
  align-items: center;
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--text-2);
  font-size: 11px;
  cursor: pointer;
}
.note__source:hover {
  color: var(--text);
  border-color: var(--border-strong);
}
.note__source-name {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  max-width: 140px;
}
.note__time {
  flex: none;
  font-variant-numeric: tabular-nums;
}
.sync {
  margin-left: auto;
  flex: none;
  padding: 2px 8px 2px 18px;
  position: relative;
  border: 0;
  border-radius: 999px;
  background: transparent;
  font-size: 11px;
  color: var(--text-3);
  text-decoration: none;
}
.sync::before {
  content: '';
  position: absolute;
  left: 7px;
  top: 50%;
  width: 6px;
  height: 6px;
  margin-top: -3px;
  border-radius: 50%;
  background: currentColor;
}
.sync--local {
  color: var(--text-3);
}
.sync--pending {
  color: var(--warn);
}
.sync--pending::before {
  animation: pulse 1s ease-in-out infinite alternate;
}
.sync--synced {
  color: var(--ok);
}
.sync--failed {
  color: var(--danger);
  cursor: pointer;
}
.sync--failed:hover {
  background: var(--hover);
}
@keyframes pulse {
  to {
    opacity: 0.3;
  }
}
.note__text {
  flex: 1;
  border: 0;
  resize: none;
  padding: 12px 14px;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 14px;
  line-height: 1.45;
  outline: none;
}
</style>
