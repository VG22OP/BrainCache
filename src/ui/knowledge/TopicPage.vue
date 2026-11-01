<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useTopicView } from '../../knowledge/topicView'
import { useWorkspace } from '../../stores/workspace'
import type { Capture, ID, PersonalThought, Source } from '../../knowledge/models'
import { formatTime } from '../../sources/youtube/url'
import ThoughtEditor from './ThoughtEditor.vue'

const emit = defineEmits<{
  back: []
  jump: [capture: Capture]
  openSource: [sourceId: ID]
}>()

const { openTopicId, closeTopic } = useTopicView()
const ws = useWorkspace()

const topic = computed(() => (openTopicId.value ? ws.topics.get(openTopicId.value) ?? null : null))
const captures = computed(() => (topic.value ? ws.capturesForTopic(topic.value.id) : []))
const sources = computed(() => (topic.value ? ws.sourcesForTopic(topic.value.id) : []))
const thoughts = computed(() => (topic.value ? ws.thoughtsForTopic(topic.value.id) : []))
const assignedIds = computed(() => new Set(captures.value.map((c) => c.id)))

// ---------- Rename ----------
const renaming = ref(false)
const draftName = ref('')
const nameEl = ref<HTMLInputElement | null>(null)

async function startRename() {
  draftName.value = topic.value?.name ?? ''
  renaming.value = true
  await nextTick()
  nameEl.value?.select()
}

function commitRename() {
  if (!topic.value) return
  if (draftName.value.trim()) ws.renameTopic(topic.value.id, draftName.value)
  renaming.value = false
}

function cancelRename() {
  renaming.value = false
}

// ---------- Delete ----------
const confirmingDelete = ref(false)

function deleteTopic() {
  if (!topic.value) return
  void ws.deleteTopic(topic.value.id)
  closeTopic()
}

// ---------- Manual assignment ----------
const pickerOpen = ref(false)
const pickerQuery = ref('')

const allCaptures = computed(() =>
  [...ws.captures.values()].sort((a, b) => b.createdAt - a.createdAt),
)

const filteredCaptures = computed(() => {
  const q = pickerQuery.value.trim().toLowerCase()
  if (!q) return allCaptures.value
  return allCaptures.value.filter(
    (c) => c.text.toLowerCase().includes(q) || c.sourceName.toLowerCase().includes(q),
  )
})

function toggleCapture(c: Capture) {
  if (!topic.value) return
  if (assignedIds.value.has(c.id)) ws.unassignCaptureFromTopic(c.id, topic.value.id)
  else ws.assignCaptureToTopic(c.id, topic.value.id)
}

function removeCapture(c: Capture) {
  if (!topic.value) return
  ws.unassignCaptureFromTopic(c.id, topic.value.id)
}

// ---------- Labels ----------
function locatorLabel(c: Capture) {
  if (c.locator.kind === 'pdf') return `p. ${c.locator.page}`
  if (c.locator.kind === 'youtube') {
    return c.locator.untimed ? 'no timestamp' : formatTime(c.locator.startTime)
  }
  return 'source'
}

function sourceKind(s: Source) {
  return s.type === 'pdf' ? 'PDF' : 'YouTube'
}

function sourceCaptureCount(s: Source) {
  return captures.value.filter((c) => c.sourceId === s.id).length
}

// ---------- Thoughts ----------
const thoughtEditorOpen = ref(false)
const editingThoughtId = ref<ID | null>(null)

function openThoughtEditor(thoughtId: ID | null = null) {
  editingThoughtId.value = thoughtId
  thoughtEditorOpen.value = true
}

function onThoughtSaved(_thought: PersonalThought) {
  thoughtEditorOpen.value = false
}

function formatDate(ts: number) {
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}
</script>

<template>
  <article class="topic" aria-live="polite">
    <header class="bar">
      <button class="back" title="Back (Esc)" @click="emit('back')">
        <svg viewBox="0 0 16 16"><path d="M10 3.5L5.5 8 10 12.5" /></svg>
        Back
      </button>
      <div class="crumb">
        <svg class="crumb-icon" viewBox="0 0 16 16">
          <path d="M2.5 3.5h4l1.5 1.5h5.5v7.5h-11z" />
        </svg>
        <span>{{ topic?.name ?? 'Topic' }}</span>
      </div>
      <div v-if="topic" class="actions">
        <button @click="startRename">Rename</button>
        <button class="danger" @click="confirmingDelete = true">Delete</button>
      </div>
    </header>

    <div class="scroll">
      <div v-if="!topic" class="page">
        <div class="state">
          <p>This topic no longer exists.</p>
          <button @click="emit('back')">Back to canvas</button>
        </div>
      </div>

      <div v-else class="page">
        <div v-if="confirmingDelete" class="confirm" role="alert">
          <span>Delete “{{ topic.name }}”? Its captures stay in your knowledge base.</span>
          <button class="danger" @click="deleteTopic">Delete topic</button>
          <button @click="confirmingDelete = false">Cancel</button>
        </div>

        <header class="head">
          <div class="head__text">
            <h1 v-if="!renaming">{{ topic.name }}</h1>
            <form v-else class="rename" @submit.prevent="commitRename">
              <input ref="nameEl" v-model="draftName" aria-label="Topic name" @keydown.esc="cancelRename" />
              <button type="submit" :disabled="!draftName.trim()">Save</button>
              <button type="button" @click="cancelRename">Cancel</button>
            </form>
            <p v-if="topic.description" class="desc">{{ topic.description }}</p>
            <p class="stats">
              {{ captures.length }} {{ captures.length === 1 ? 'capture' : 'captures' }} ·
              {{ sources.length }} {{ sources.length === 1 ? 'source' : 'sources' }}
            </p>
          </div>
          <button class="add" :class="{ on: pickerOpen }" @click="pickerOpen = !pickerOpen">
            {{ pickerOpen ? 'Done' : 'Add captures' }}
          </button>
        </header>

        <section v-if="pickerOpen" class="picker">
          <div class="picker__head">
            <h2>Assign captures</h2>
            <input
              v-model="pickerQuery"
              type="search"
              placeholder="Search captures"
              aria-label="Search captures"
            />
          </div>
          <p v-if="!allCaptures.length" class="muted">
            No captures yet. Capture a passage on the canvas first.
          </p>
          <ul v-else class="picker__list">
            <li v-for="c in filteredCaptures" :key="c.id">
              <label class="pick">
                <input type="checkbox" :checked="assignedIds.has(c.id)" @change="toggleCapture(c)" />
                <span class="pick__text">{{ c.text }}</span>
                <span class="pick__meta">{{ c.sourceName }} · {{ locatorLabel(c) }}</span>
              </label>
            </li>
          </ul>
          <p v-if="allCaptures.length && !filteredCaptures.length" class="muted">No captures match.</p>
        </section>

        <section class="block">
          <h2>Sources</h2>
          <p v-if="!sources.length" class="muted">Sources appear here once captures are assigned.</p>
          <ul v-else class="sources">
            <li v-for="s in sources" :key="s.id">
              <button class="source" @click="emit('openSource', s.id)">
                <span class="source__kind">{{ sourceKind(s) }}</span>
                <span class="source__name">{{ s.name }}</span>
                <span class="source__count">{{ sourceCaptureCount(s) }}</span>
              </button>
            </li>
          </ul>
        </section>

        <section class="block">
          <h2>Captures</h2>
          <p v-if="!captures.length" class="muted">
            No captures yet. Use “Add captures” to file some here.
          </p>
          <ul v-else class="captures">
            <li v-for="c in captures" :key="c.id" class="capture">
              <p class="capture__text">{{ c.text }}</p>
              <div class="capture__foot">
                <span class="capture__meta">{{ c.sourceName }} · {{ locatorLabel(c) }}</span>
                <span class="capture__actions">
                  <button @click="emit('jump', c)">Open</button>
                  <button class="ghost" @click="removeCapture(c)">Remove</button>
                </span>
              </div>
            </li>
          </ul>
        </section>

        <section class="block">
          <div class="block__head">
            <h2>Thoughts</h2>
            <button class="add-thought" @click="openThoughtEditor()">Add a thought</button>
          </div>
          <p v-if="!thoughts.length" class="muted">
            Personal thoughts about this topic will appear here.
          </p>
          <ul v-else class="thoughts">
            <li v-for="t in thoughts" :key="t.id" class="thought">
              <p class="thought__text">{{ t.text }}</p>
              <div class="thought__foot">
                <span class="thought__meta">
                  {{ t.version }} {{ t.version === 1 ? 'version' : 'versions' }} ·
                  {{ formatDate(t.updatedAt) }}
                </span>
                <button @click="openThoughtEditor(t.id)">Edit</button>
              </div>
            </li>
          </ul>
        </section>

        <ThoughtEditor
          v-if="thoughtEditorOpen"
          :thought-id="editingThoughtId"
          :topic-id="topic.id"
          heading="Thought on this topic"
          @close="thoughtEditorOpen = false"
          @saved="onThoughtSaved"
        />
      </div>
    </div>
  </article>
</template>

<style scoped>
.topic {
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
.crumb-icon {
  flex: none;
  width: 15px;
  height: 15px;
  color: var(--accent);
}
.actions {
  display: flex;
  gap: 6px;
}
.actions button,
.rename button,
.state button,
.confirm button {
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
.actions button:hover,
.rename button:hover,
.state button:hover,
.confirm button:hover {
  border-color: var(--border-strong);
  background: var(--hover);
}
.danger {
  color: var(--danger);
}
.scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.page {
  max-width: 760px;
  margin: 0 auto;
  padding: 32px 28px 80px;
  color: var(--text);
}
.confirm {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 20px;
  padding: 9px 12px;
  border: 1px solid var(--danger);
  border-radius: 8px;
  background: var(--danger-soft, var(--hover));
  color: var(--text);
  font-size: 12.5px;
}
.confirm span {
  flex: 1;
}
.head {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  margin-bottom: 26px;
}
.head__text {
  flex: 1;
  min-width: 0;
}
h1 {
  margin: 0 0 6px;
  font-size: 2em;
  line-height: 1.2;
  letter-spacing: -0.02em;
  overflow-wrap: anywhere;
}
.desc {
  margin: 0 0 6px;
  color: var(--text-2);
  font-size: var(--text-small);
  line-height: 1.5;
}
.stats {
  margin: 0;
  color: var(--text-3);
  font-size: var(--text-caption);
}
.add {
  flex: none;
  height: 32px;
  padding: 0 14px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
.add:hover,
.add.on {
  border-color: var(--accent);
  background: var(--accent-soft);
}
.rename {
  display: flex;
  gap: 6px;
  align-items: center;
}
.rename input {
  flex: 1;
  min-width: 0;
  height: 36px;
  padding: 0 10px;
  border: 1px solid var(--accent);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 1.4em;
  outline: none;
}
.picker {
  margin-bottom: 26px;
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface-2);
}
.picker__head {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 10px;
}
.picker__head h2 {
  flex: none;
  margin: 0;
}
.picker__head input {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  outline: none;
}
.picker__head input:focus {
  border-color: var(--accent);
}
.picker__list {
  max-height: 320px;
  overflow-y: auto;
}
.pick {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 7px 6px;
  border-radius: 7px;
  cursor: pointer;
}
.pick:hover {
  background: var(--hover);
}
.pick input {
  flex: none;
  margin-top: 3px;
  accent-color: var(--accent);
}
.pick__text {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.pick__meta {
  flex: none;
  max-width: 40%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--text-3);
  font-size: 11.5px;
}
.block {
  margin-top: 26px;
  padding-top: 16px;
  border-top: 1px solid var(--border);
}
.block h2 {
  margin: 0 0 10px;
  color: var(--text-3);
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.07em;
  text-transform: uppercase;
}
.block__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
}
.block__head h2 {
  margin: 0;
}
.add-thought {
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.add-thought:hover {
  border-color: var(--border-strong);
  background: var(--hover);
}
.thoughts {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.thought {
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface);
}
.thought__text {
  margin: 0 0 8px;
  font-size: 14px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.thought__foot {
  display: flex;
  align-items: center;
  gap: 10px;
}
.thought__meta {
  flex: 1;
  color: var(--text-3);
  font-size: 11.5px;
}
.thought__foot button {
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.thought__foot button:hover {
  border-color: var(--border-strong);
  background: var(--hover);
}
ul {
  list-style: none;
  margin: 0;
  padding: 0;
}
.sources {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 8px;
}
.source {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 9px 11px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  text-align: left;
  cursor: pointer;
}
.source:hover {
  border-color: var(--border-strong);
  background: var(--hover);
}
.source__kind {
  flex: none;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}
.source__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.source__count {
  flex: none;
  color: var(--text-3);
  font-size: 11.5px;
}
.captures {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.capture {
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface);
}
.capture__text {
  margin: 0 0 8px;
  font-size: 14px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.capture__foot {
  display: flex;
  align-items: center;
  gap: 10px;
}
.capture__meta {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--text-3);
  font-size: 11.5px;
}
.capture__actions {
  flex: none;
  display: flex;
  gap: 6px;
}
.capture__actions button {
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.capture__actions button:hover {
  border-color: var(--border-strong);
  background: var(--hover);
}
.capture__actions .ghost {
  color: var(--text-2);
}
.muted {
  margin: 0;
  color: var(--text-3);
  font-size: 12.5px;
  line-height: 1.5;
}
.state {
  padding: 24px 0;
  color: var(--text-2);
}
</style>
