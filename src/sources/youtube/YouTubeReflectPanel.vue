<script setup lang="ts">
import { computed, ref } from 'vue'
import { useWorkspace } from '../../stores/workspace'
import type { Capture, ID, PersonalThought, ReflectionResult, Topic } from '../../knowledge/models'
import { buildReflectionContext, requestReflection } from './reflect'
import ThoughtEditor from '../../ui/knowledge/ThoughtEditor.vue'

const props = defineProps<{
  captures: Capture[]
  videoId: string
  title: string
  sourceId: ID
}>()

const ws = useWorkspace()

const focus = ref('')
const loading = ref(false)
const error = ref<string | null>(null)
const result = ref<ReflectionResult | null>(null)
const editorOpen = ref(false)
const editingThoughtId = ref<ID | null>(null)
const saved = ref(false)

/** Thoughts about this video or any of its captures, deduplicated. */
const thoughts = computed(() => {
  const map = new Map<ID, PersonalThought>()
  for (const t of ws.thoughtsForSource(props.sourceId)) map.set(t.id, t)
  for (const c of props.captures) for (const t of ws.thoughtsForCapture(c.id)) map.set(t.id, t)
  return [...map.values()]
})

/** Topics the user already filed this video's captures under. */
const topics = computed(() => {
  const map = new Map<ID, Topic>()
  for (const c of props.captures) for (const t of ws.topicsForCapture(c.id)) map.set(t.id, t)
  return [...map.values()]
})

const canReflect = computed(() => props.captures.length > 0 || thoughts.value.length > 0)

const relatedThought = computed(() =>
  result.value?.relatedThoughtId ? ws.thoughts.get(result.value.relatedThoughtId) ?? null : null,
)
const relatedCapture = computed(() =>
  result.value?.relatedCaptureId
    ? props.captures.find((c) => c.id === result.value!.relatedCaptureId) ?? null
    : null,
)

const reflectionText = computed(() => {
  const r = result.value
  if (!r) return ''
  return [r.newInformation, '', `Question: ${r.question}`, r.note ? `\n${r.note}` : '']
    .join('\n')
    .trim()
})

async function reflect() {
  if (loading.value || !canReflect.value) return
  loading.value = true
  error.value = null
  result.value = null
  saved.value = false
  try {
    const ctx = buildReflectionContext({
      captures: props.captures,
      thoughts: thoughts.value,
      topics: topics.value,
      focus: focus.value,
    })
    result.value = await requestReflection({
      videoId: props.videoId,
      title: props.title,
      focus: focus.value.trim() || undefined,
      ...ctx,
    })
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Could not reflect on this video.'
  } finally {
    loading.value = false
  }
}

function openSave() {
  editingThoughtId.value = null
  editorOpen.value = true
}

function openRelatedThought() {
  if (!relatedThought.value) return
  editingThoughtId.value = relatedThought.value.id
  editorOpen.value = true
}

function onSaved() {
  editorOpen.value = false
  saved.value = true
}

function reset() {
  result.value = null
  error.value = null
  saved.value = false
}
</script>

<template>
  <div class="rp" data-scrollable>
    <header class="rp__head">
      <h3>Reflect</h3>
      <p>Connect this video to your own thinking. Nothing is saved until you choose.</p>
    </header>

    <div class="rp__focus">
      <label for="rp-focus">What are you trying to think through? <span>(optional)</span></label>
      <textarea
        id="rp-focus"
        v-model="focus"
        rows="2"
        placeholder="A question, a tension, something you noticed…"
        :disabled="loading"
      />
    </div>

    <div class="rp__actions">
      <button class="rp__btn rp__btn--primary" :disabled="loading || !canReflect" @click="reflect">
        {{ loading ? 'Reflecting…' : result ? 'Reflect again' : 'Reflect' }}
      </button>
      <button v-if="result" class="rp__btn" @click="reset">Clear</button>
    </div>

    <p v-if="!canReflect" class="rp__hint">
      Capture something from this video first. Reflections connect your captures to your own thinking.
    </p>

    <div v-if="loading" class="rp__skeleton" role="status" aria-label="Reflecting">
      <div class="rp__skeleton-line" style="width: 88%" />
      <div class="rp__skeleton-line" style="width: 72%" />
      <div class="rp__skeleton-block" />
    </div>

    <div v-else-if="error" class="rp__state rp__state--error" role="alert">
      <strong>Reflection unavailable</strong>
      <p>{{ error }}</p>
      <button class="rp__btn" @click="reflect">Try again</button>
    </div>

    <template v-else-if="result">
      <section class="rp__card">
        <h4>Connection</h4>
        <p>{{ result.newInformation }}</p>
      </section>

      <section class="rp__card rp__card--question">
        <h4>Question for you</h4>
        <p>{{ result.question }}</p>
      </section>

      <section v-if="relatedThought" class="rp__card rp__card--related">
        <h4>Related thought</h4>
        <p>{{ relatedThought.text }}</p>
        <button class="rp__link" @click="openRelatedThought">Open thought</button>
      </section>

      <section v-if="relatedCapture" class="rp__card rp__card--related">
        <h4>Related capture</h4>
        <p>{{ relatedCapture.text }}</p>
      </section>

      <section v-if="result.note" class="rp__card">
        <h4>Note</h4>
        <p>{{ result.note }}</p>
      </section>

      <div class="rp__save">
        <button class="rp__btn rp__btn--primary" :disabled="saved" @click="openSave">
          Save as thought
        </button>
        <span v-if="saved" class="rp__saved" role="status">Saved as a thought.</span>
      </div>
      <p class="rp__note">
        AI-generated from your captures and thoughts. Nothing is saved until you choose.
      </p>
    </template>

    <div v-else class="rp__state">
      <p>
        Reflection is a one-shot thinking prompt, not a chat. It looks at a bounded set of your
        captures and thoughts, offers one connection, and asks one question.
      </p>
    </div>

    <ThoughtEditor
      v-if="editorOpen"
      :thought-id="editingThoughtId"
      :source-id="sourceId"
      :capture-id="result?.relatedCaptureId"
      :initial-text="editingThoughtId ? undefined : reflectionText"
      kind="reflection"
      heading="Save reflection as a thought"
      @close="editorOpen = false"
      @saved="onSaved"
    />
  </div>
</template>

<style scoped>
.rp {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-3) var(--space-4) var(--space-6);
  color: var(--text);
  font-size: var(--text-small);
  line-height: 1.55;
}
.rp__head h3 {
  margin: 0 0 4px;
  font-size: var(--text-h4);
  font-weight: 550;
  letter-spacing: -0.01em;
}
.rp__head p {
  margin: 0 0 var(--space-3);
  color: var(--text-2);
  font-size: var(--text-caption);
  line-height: 1.5;
}
.rp__focus {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-bottom: var(--space-3);
}
.rp__focus label {
  color: var(--text-2);
  font-size: var(--text-caption);
}
.rp__focus label span {
  color: var(--text-3);
}
.rp__focus textarea {
  resize: vertical;
  min-height: 58px;
  max-height: 140px;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  background: var(--surface-2);
  color: var(--text);
  font: inherit;
  font-size: var(--text-small);
  line-height: 1.5;
}
.rp__focus textarea:focus {
  border-color: var(--accent);
  outline: none;
}
.rp__focus textarea::placeholder {
  color: var(--text-3);
}
.rp__actions {
  display: flex;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}
.rp__btn {
  height: 32px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: var(--text-small);
  cursor: pointer;
}
.rp__btn:hover:not(:disabled) {
  border-color: var(--border-strong);
  background: var(--hover);
}
.rp__btn--primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-text);
}
.rp__btn--primary:hover:not(:disabled) {
  background: var(--accent-strong);
}
.rp__btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.rp__hint {
  margin: 0 0 var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-medium);
  background: var(--hover);
  color: var(--text-2);
  font-size: var(--text-caption);
  line-height: 1.5;
}
.rp__skeleton {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.rp__skeleton-line,
.rp__skeleton-block {
  border-radius: var(--radius-small);
  background: linear-gradient(90deg, var(--hover) 0%, var(--border) 50%, var(--hover) 100%) 0 0 / 200% 100%;
  animation: shimmer 1.4s linear infinite;
}
.rp__skeleton-line {
  height: 12px;
}
.rp__skeleton-block {
  height: 84px;
  margin-top: var(--space-2);
}
@keyframes shimmer {
  to {
    background-position: -200% 0;
  }
}
.rp__state {
  padding: var(--space-4) 0;
  color: var(--text-2);
  font-size: var(--text-small);
}
.rp__state p {
  margin: 0 0 var(--space-3);
}
.rp__state--error {
  padding: var(--space-3);
  border: 1px solid var(--danger);
  border-radius: var(--radius-medium);
  background: var(--danger-soft);
  color: var(--text);
}
.rp__state--error strong {
  display: block;
  margin-bottom: 4px;
  color: var(--danger);
}
.rp__card {
  margin-bottom: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-large);
  background: var(--surface);
}
.rp__card h4 {
  margin: 0 0 5px;
  color: var(--text-3);
  font-size: 10.5px;
  font-weight: 650;
  letter-spacing: 0.07em;
  text-transform: uppercase;
}
.rp__card p {
  margin: 0;
  font-size: var(--text-small);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.rp__card--question {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.rp__card--question h4 {
  color: var(--accent);
}
.rp__card--related {
  background: var(--surface-2);
}
.rp__link {
  margin-top: 6px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  font-size: var(--text-caption);
  cursor: pointer;
}
.rp__save {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
.rp__saved {
  color: var(--text-2);
  font-size: var(--text-caption);
}
.rp__note {
  margin: var(--space-3) 0 0;
  color: var(--text-3);
  font-size: var(--text-caption);
  line-height: 1.5;
}
</style>
