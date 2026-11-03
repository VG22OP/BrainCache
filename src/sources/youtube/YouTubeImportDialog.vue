<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ImportFormat, ImportedTranscript } from './transcript'
import { parseImportedTranscriptWithMeta } from './transcript'
import { formatTime } from './url'

const props = defineProps<{ mode?: 'paste' | 'file'; error: string | null; importing: boolean }>()
const emit = defineEmits<{ close: []; import: [text: string, format?: ImportFormat] }>()

const text = ref('')
const card = ref<HTMLElement | null>(null)
const textarea = ref<HTMLTextAreaElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const pasteError = ref<string | null>(null)
const pasting = ref(false)
const fileName = ref<string | null>(null)
/** Forced by the picked file's extension; null means auto-detect. */
const fileFormat = ref<ImportFormat | null>(null)

// ---------- Validation preview (debounced) ----------
const preview = ref<ImportedTranscript | null>(null)
const previewing = ref(false)
let previewTimer: number | undefined

const previewItems = computed(() => preview.value?.segments.slice(0, 3) ?? [])
const canImport = computed(() => (preview.value?.segments.length ?? 0) > 0)

const FORMAT_LABELS: Record<ImportedTranscript['format'], string> = {
  vtt: 'WebVTT',
  srt: 'SubRip (.srt)',
  timestamped: 'Timestamped text',
  text: 'Plain text (no timestamps)',
}

const FILE_FORMAT_LABELS: Record<ImportFormat, string> = {
  vtt: 'WebVTT',
  srt: 'SubRip (.srt)',
  txt: 'Text file (auto-detected)',
}

function formatLabel(f: ImportedTranscript['format']): string {
  return FORMAT_LABELS[f]
}

function fileFormatLabel(f: ImportFormat): string {
  return FILE_FORMAT_LABELS[f]
}

watch([text, fileFormat], () => {
  if (previewTimer) clearTimeout(previewTimer)
  if (!text.value.trim()) {
    preview.value = null
    previewing.value = false
    return
  }
  previewing.value = true
  previewTimer = window.setTimeout(() => {
    preview.value = parseImportedTranscriptWithMeta(
      text.value,
      fileFormat.value ? { format: fileFormat.value } : undefined,
    )
    previewing.value = false
  }, 250)
})

onBeforeUnmount(() => {
  if (previewTimer) clearTimeout(previewTimer)
})

onMounted(() =>
  nextTick(() => {
    if (props.mode === 'file') fileInput.value?.click()
    else textarea.value?.focus()
  }),
)

function submit() {
  if (!canImport.value) return
  emit('import', text.value, fileFormat.value ?? undefined)
}

async function onFileChosen(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  fileName.value = file.name
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase()
  fileFormat.value = ext === 'srt' || ext === 'vtt' || ext === 'txt' ? ext : null
  text.value = await file.text()
  await nextTick()
  textarea.value?.focus()
}

function clearFormat() {
  fileFormat.value = null
}

async function pasteFromClipboard() {
  pasteError.value = null
  pasting.value = true
  try {
    const clip = await navigator.clipboard.readText()
    if (!clip.trim()) {
      pasteError.value = 'The clipboard is empty.'
      return
    }
    text.value = clip
    await nextTick()
    textarea.value?.focus()
  } catch {
    pasteError.value = 'Clipboard access was denied. Paste with Ctrl+V instead.'
  } finally {
    pasting.value = false
  }
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.stopPropagation()
    emit('close')
    return
  }
  if (e.key !== 'Tab' || !card.value) return
  const focusables = [
    ...card.value.querySelectorAll<HTMLElement>('button, textarea, input, select, [tabindex]:not([tabindex="-1"])'),
  ].filter((el) => !el.hasAttribute('disabled'))
  if (!focusables.length) return
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault()
    last.focus()
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault()
    first.focus()
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="modal" appear>
      <div
        class="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="yt-import-title"
        @pointerdown.self="emit('close')"
        @keydown="onKeydown"
      >
        <div ref="card" class="modal__card">
          <header class="modal__head">
            <div>
              <h2 id="yt-import-title">Import transcript</h2>
              <p>
                Paste a VTT/SRT transcript or lines like “0:00 text”, or choose a
                .srt / .vtt / .txt file.
              </p>
            </div>
            <button type="button" class="modal__close" aria-label="Close" @click="emit('close')">×</button>
          </header>

          <input
            ref="fileInput"
            type="file"
            class="modal__file-native"
            accept=".srt,.vtt,.txt"
            aria-label="Transcript file"
            @change="onFileChosen"
          />

          <div class="modal__sources">
            <button type="button" class="modal__file-btn" @click="fileInput?.click()">
              Choose file (.srt / .vtt / .txt)
            </button>
            <button type="button" :disabled="pasting" @click="pasteFromClipboard">
              {{ pasting ? 'Pasting…' : 'Paste from clipboard' }}
            </button>
          </div>

          <p v-if="fileName" class="modal__file-name">
            <span>Loaded: {{ fileName }}</span>
            <span v-if="fileFormat" class="modal__chip">
              parsed as {{ fileFormatLabel(fileFormat) }}
              <button type="button" aria-label="Auto-detect format instead" @click="clearFormat">×</button>
            </span>
          </p>

          <textarea
            ref="textarea"
            v-model="text"
            data-scrollable
            placeholder="0:00 Welcome to the video…"
            aria-label="Transcript text"
          />

          <p v-if="previewing" class="modal__preview-status" role="status">Reading transcript…</p>
          <div v-else-if="preview" class="modal__preview" role="status">
            <p class="modal__preview-line">
              <strong>{{ formatLabel(preview.format) }}</strong>
              <span>
                {{ preview.segments.length }} segment{{ preview.segments.length === 1 ? '' : 's' }}
                <template v-if="preview.untimed">· no timestamps (imports as untimed)</template>
                <template v-else-if="preview.segments.length">· timestamps detected</template>
              </span>
            </p>
            <p v-if="preview.skipped" class="modal__preview-warn">
              {{ preview.skipped }} block{{ preview.skipped === 1 ? '' : 's' }} could not be read and will be
              skipped.
            </p>
            <ul v-if="previewItems.length" class="modal__preview-list" aria-label="First segments">
              <li v-for="s in previewItems" :key="s.id">
                <span class="modal__preview-time">{{ preview.untimed ? '—' : formatTime(s.start) }}</span>
                <span>{{ s.text }}</span>
              </li>
            </ul>
          </div>

          <p v-if="error" class="modal__error" role="alert">{{ error }}</p>
          <p v-if="pasteError" class="modal__error" role="alert">{{ pasteError }}</p>
          <footer class="modal__actions">
            <button type="button" @click="emit('close')">Cancel</button>
            <button type="button" class="primary" :disabled="importing || !canImport" @click="submit">
              {{ importing ? 'Importing…' : 'Import' }}
            </button>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.modal {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: center;
  padding: var(--space-4);
  background: rgb(0 0 0 / 0.6);
  backdrop-filter: blur(4px);
}
.modal__card {
  width: min(560px, 100%);
  max-height: 100%;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background: var(--surface);
  box-shadow: var(--shadow-pop);
  color: var(--text);
  font-size: var(--text-small);
}
.modal__head {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
}
.modal__head > div {
  flex: 1;
  min-width: 0;
}
.modal__head h2 {
  margin: 0;
  font-size: var(--text-h4);
  font-weight: 500;
  line-height: 1.3;
  text-wrap: balance;
}
.modal__head p {
  margin: var(--space-1) 0 0;
  color: var(--text-2);
  font-size: var(--text-caption);
  line-height: 1.5;
}
.modal__close {
  flex: none;
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-medium);
  background: transparent;
  color: var(--text-3);
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
}
.modal__close:hover {
  background: var(--hover);
  color: var(--text);
}
.modal__file-native {
  display: none;
}
.modal__sources {
  display: flex;
  gap: var(--space-2);
}
.modal__sources button {
  height: 32px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-medium);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.modal__sources button:hover {
  background: var(--hover);
}
.modal__sources .modal__file-btn {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}
.modal__file-name {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  color: var(--text-2);
  font-size: var(--text-caption);
}
.modal__chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--text-3);
}
.modal__chip button {
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}
.modal__chip button:hover {
  color: var(--danger);
}
textarea {
  min-height: 180px;
  max-height: 40vh;
  resize: vertical;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-medium);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: var(--text-small);
  line-height: 1.55;
}
textarea::placeholder {
  color: var(--text-3);
}
.modal__preview-status {
  margin: 0;
  color: var(--text-3);
  font-size: var(--text-caption);
}
.modal__preview {
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  background: var(--surface-2);
  font-size: var(--text-caption);
}
.modal__preview-line {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin: 0;
  color: var(--text-2);
}
.modal__preview-line strong {
  color: var(--text);
}
.modal__preview-warn {
  margin: var(--space-1) 0 0;
  color: var(--warn);
}
.modal__preview-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: var(--space-2) 0 0;
  padding: 0;
  list-style: none;
}
.modal__preview-list li {
  display: flex;
  gap: var(--space-2);
  color: var(--text-3);
}
.modal__preview-time {
  flex: none;
  min-width: 40px;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.modal__error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger);
  border-radius: var(--radius-medium);
  background: var(--danger-soft);
  color: var(--danger);
  font-size: var(--text-caption);
}
.modal__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}
.modal__actions button {
  height: 36px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: var(--text-small);
  cursor: pointer;
}
.modal__actions button:hover {
  background: var(--hover);
}
.modal__actions button.primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-text);
}
.modal__actions button.primary:hover {
  background: var(--accent-strong);
}
.modal__actions button:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.modal-enter-active,
.modal-leave-active {
  transition: opacity var(--duration-base) var(--ease-out);
}
.modal-enter-active .modal__card,
.modal-leave-active .modal__card {
  transition:
    transform var(--duration-base) var(--ease-spring),
    opacity var(--duration-base) var(--ease-out);
}
.modal-enter-from,
.modal-leave-to {
  opacity: 0;
}
.modal-enter-from .modal__card,
.modal-leave-to .modal__card {
  opacity: 0;
  transform: scale(0.97);
}
.modal-leave-active,
.modal-leave-active .modal__card {
  transition-duration: var(--duration-fast);
  transition-timing-function: var(--ease-in);
}
</style>
