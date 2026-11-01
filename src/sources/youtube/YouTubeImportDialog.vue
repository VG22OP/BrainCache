<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue'

defineProps<{ error: string | null; importing: boolean }>()
const emit = defineEmits<{ close: []; import: [text: string] }>()

const text = ref('')
const card = ref<HTMLElement | null>(null)
const textarea = ref<HTMLTextAreaElement | null>(null)
const pasteError = ref<string | null>(null)
const pasting = ref(false)

onMounted(() => nextTick(() => textarea.value?.focus()))

function submit() {
  emit('import', text.value)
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
              <p>Paste a VTT/SRT transcript, or lines like “0:00 text”.</p>
            </div>
            <button type="button" class="modal__close" aria-label="Close" @click="emit('close')">×</button>
          </header>
          <textarea
            ref="textarea"
            v-model="text"
            data-scrollable
            placeholder="0:00 Welcome to the video…"
            aria-label="Transcript text"
          />
          <p v-if="error" class="modal__error" role="alert">{{ error }}</p>
          <p v-if="pasteError" class="modal__error" role="alert">{{ pasteError }}</p>
          <footer class="modal__actions">
            <button type="button" :disabled="pasting" @click="pasteFromClipboard">
              {{ pasting ? 'Pasting…' : 'Paste from clipboard' }}
            </button>
            <button type="button" @click="emit('close')">Cancel</button>
            <button type="button" class="primary" :disabled="importing" @click="submit">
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
