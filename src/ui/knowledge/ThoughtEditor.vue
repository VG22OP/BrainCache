<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useWorkspace } from '../../stores/workspace'
import type { ID, PersonalThought, ThoughtVersionKind } from '../../knowledge/models'

const props = defineProps<{
  thoughtId?: ID | null
  topicId?: ID
  captureId?: ID
  sourceId?: ID
  heading?: string
  /** Pre-fill a new thought (for example, a saved reflection). */
  initialText?: string
  /** Version kind for a new thought; edits always use `edit`. */
  kind?: ThoughtVersionKind
}>()

const emit = defineEmits<{ close: []; saved: [thought: PersonalThought] }>()

const ws = useWorkspace()
const card = ref<HTMLElement | null>(null)
const textarea = ref<HTMLTextAreaElement | null>(null)

const existing = computed(() => (props.thoughtId ? ws.thoughts.get(props.thoughtId) ?? null : null))
const draft = ref(existing.value?.text ?? props.initialText ?? '')
const showHistory = ref(false)
const versions = computed(() => (existing.value ? ws.versionsForThought(existing.value.id) : []))
const canSave = computed(
  () => draft.value.trim().length > 0 && draft.value.trim() !== existing.value?.text,
)

onMounted(() => nextTick(() => textarea.value?.focus()))
watch(
  () => [props.thoughtId, props.initialText],
  () => {
    draft.value = existing.value?.text ?? props.initialText ?? ''
    showHistory.value = false
  },
)

function save() {
  if (!draft.value.trim()) return
  const thought = existing.value
    ? ws.updateThought(existing.value.id, draft.value)
    : ws.createThought({
        text: draft.value,
        topicId: props.topicId,
        captureId: props.captureId,
        sourceId: props.sourceId,
        kind: props.kind,
      })
  if (thought) emit('saved', thought)
}

function restore(version: number) {
  const thought = existing.value ? ws.restoreThoughtVersion(existing.value.id, version) : null
  if (thought) {
    draft.value = thought.text
    emit('saved', thought)
  }
}

function formatDate(ts: number) {
  return new Date(ts).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.stopPropagation()
    emit('close')
    return
  }
  if (e.key !== 'Tab' || !card.value) return
  const focusables = [
    ...card.value.querySelectorAll<HTMLElement>(
      'button, textarea, input, select, [tabindex]:not([tabindex="-1"])',
    ),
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
        aria-labelledby="thought-title"
        @pointerdown.self="emit('close')"
        @keydown="onKeydown"
      >
        <div ref="card" class="modal__card">
          <header class="modal__head">
            <div>
              <h2 id="thought-title">{{ heading ?? (existing ? 'Edit thought' : 'New thought') }}</h2>
              <p v-if="existing">Version {{ existing.version }}. Earlier versions are kept.</p>
              <p v-else>Your own words. Nothing is generated or changed automatically.</p>
            </div>
            <button type="button" class="modal__close" aria-label="Close" @click="emit('close')">×</button>
          </header>

          <textarea
            ref="textarea"
            v-model="draft"
            data-scrollable
            placeholder="What are you thinking?"
            aria-label="Thought text"
          />

          <div v-if="existing" class="history">
            <button
              type="button"
              class="history__toggle"
              :aria-expanded="showHistory"
              @click="showHistory = !showHistory"
            >
              {{ showHistory ? 'Hide' : 'Show' }} version history ({{ versions.length }})
            </button>
            <ol v-if="showHistory" class="history__list">
              <li v-for="v in versions" :key="v.id">
                <div class="history__meta">
                  <span>v{{ v.version }} · {{ v.kind }}</span>
                  <span>{{ formatDate(v.createdAt) }}</span>
                  <button
                    v-if="v.version !== existing.version"
                    type="button"
                    @click="restore(v.version)"
                  >
                    Restore
                  </button>
                </div>
                <p>{{ v.text }}</p>
              </li>
            </ol>
          </div>

          <footer class="modal__actions">
            <button type="button" @click="emit('close')">Cancel</button>
            <button type="button" class="primary" :disabled="!canSave" @click="save">
              {{ existing ? 'Save new version' : 'Save thought' }}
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
  width: min(600px, 100%);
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
  min-height: 170px;
  max-height: 38vh;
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
.history {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.history__toggle {
  align-self: flex-start;
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  font-size: var(--text-caption);
  cursor: pointer;
}
.history__list {
  max-height: 220px;
  overflow-y: auto;
  margin: 0;
  padding: 0;
  list-style: none;
  border-top: 1px solid var(--border);
}
.history__list li {
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--border);
}
.history__meta {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--text-3);
  font-size: 11px;
}
.history__meta span:first-child {
  flex: 1;
  font-weight: 600;
  letter-spacing: 0.03em;
  text-transform: uppercase;
}
.history__meta button {
  padding: 1px 7px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.history__meta button:hover {
  border-color: var(--border-strong);
  background: var(--hover);
}
.history__list p {
  margin: 4px 0 0;
  color: var(--text-2);
  font-size: 12.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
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
.modal__actions button:hover:not(:disabled) {
  background: var(--hover);
}
.modal__actions button.primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-text);
}
.modal__actions button.primary:hover:not(:disabled) {
  background: var(--accent-strong);
}
.modal__actions button:disabled {
  opacity: 0.5;
  cursor: default;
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
