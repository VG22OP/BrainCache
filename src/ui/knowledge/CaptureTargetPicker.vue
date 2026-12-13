<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useLibrary } from '../../knowledge/library'
import { useWorkspace } from '../../stores/workspace'
import type { ID } from '../../knowledge/models'
import KnowledgeIcon from './KnowledgeIcon.vue'

// Where this source's captures go. Set once per PDF, so capturing itself
// stays a single motion with no prompt.
const props = defineProps<{ sourceId: ID }>()

const lib = useLibrary()
const ws = useWorkspace()
const open = ref(false)
const query = ref('')
const root = ref<HTMLElement | null>(null)
const input = ref<HTMLInputElement | null>(null)

const source = computed(() => ws.sources.get(props.sourceId))
const current = computed(() => {
  const id = source.value?.knowledgePageId
  if (!id) return null
  return lib.pages.get(id) ?? { id, title: 'Linked page', icon: undefined }
})

/** Only pages of the library this source's captures sync to (Books for PDFs, Videos for YouTube). */
const library = computed(() => lib.libraryFor(source.value?.type === 'youtube' ? 'youtube' : 'pdf'))
const options = computed(() => {
  const id = library.value?.id
  if (query.value.trim()) return lib.search(query.value, 60).filter((p) => p.libraryId === id).slice(0, 30)
  return [...lib.pages.values()]
    .filter((p) => p.libraryId === id && !p.nested)
    .sort((a, b) => a.title.localeCompare(b.title))
    .slice(0, 40)
})

async function toggle() {
  open.value = !open.value
  if (open.value) {
    query.value = ''
    await nextTick()
    input.value?.focus()
  }
}

function pick(id: ID | undefined) {
  ws.setSourceKnowledgePage(props.sourceId, id)
  open.value = false
}

function onDocDown(e: PointerEvent) {
  if (root.value && !root.value.contains(e.target as Node)) open.value = false
}
watch(open, (v) => (v ? document.addEventListener('pointerdown', onDocDown, true) : document.removeEventListener('pointerdown', onDocDown, true)))
onBeforeUnmount(() => document.removeEventListener('pointerdown', onDocDown, true))
</script>

<template>
  <div v-if="library" ref="root" class="target">
    <button class="target__btn" :title="`Captures from this PDF go to: ${current?.title ?? 'its own page'}`" @click="toggle">
      <span class="arrow">→</span>
      <span class="name">{{ current?.title ?? 'Own page' }}</span>
      <span class="caret">▾</span>
    </button>
    <div v-if="open" class="pop" role="dialog" aria-label="Save captures to">
      <div class="pop__head">Save captures to…</div>
      <input ref="input" v-model="query" placeholder="Search pages" @keydown.esc.stop="open = false" @keydown.stop />
      <ul>
        <li>
          <button :class="{ on: !source?.knowledgePageId }" @click="pick(undefined)">
            <KnowledgeIcon kind="page" />
            <span>This PDF’s own page <small>(created on first capture)</small></span>
          </button>
        </li>
        <li v-for="p in options" :key="p.id">
          <button :class="{ on: source?.knowledgePageId === p.id }" @click="pick(p.id)">
            <KnowledgeIcon :icon="p.icon" kind="page" />
            <span>{{ p.title }}</span>
          </button>
        </li>
        <li v-if="query.trim() && !options.length" class="none">No page titles match.</li>
      </ul>
    </div>
  </div>
</template>

<style scoped>
.target {
  position: relative;
  border-left: 1px solid var(--border);
  padding-left: 4px;
}
/* Own button styles: the PDF bar's styles are scoped and don't reach here. */
button {
  border: 0;
  background: none;
  color: var(--text);
  font: inherit;
  cursor: pointer;
}
.target__btn {
  display: flex;
  align-items: center;
  gap: 4px;
  max-width: 170px;
  height: 22px;
  padding: 0 6px;
  border-radius: 5px;
  font-size: 12px;
  color: var(--text-2);
}
.target__btn:hover {
  background: var(--hover);
  color: var(--text);
}
.arrow,
.caret {
  color: var(--text-3);
  font-size: 11px;
}
.name {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.pop {
  position: absolute;
  right: 0;
  bottom: calc(100% + 8px);
  width: 260px;
  padding: 8px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  box-shadow: var(--shadow-lg);
  z-index: 5;
}
.pop__head {
  padding: 2px 4px 6px;
  color: var(--text-3);
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}
.pop input {
  width: 100%;
  height: 28px;
  margin-bottom: 6px;
  padding: 0 8px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
  outline: none;
}
.pop input:focus {
  border-color: var(--accent);
}
.pop ul {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 220px;
  overflow-y: auto;
}
.pop li button {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 28px;
  padding: 3px 6px;
  border-radius: 6px;
  font-size: 12.5px;
  text-align: left;
}
.pop li button:hover {
  background: var(--hover);
}
.pop li button span {
  overflow: hidden;
  text-overflow: ellipsis;
}
.pop li button.on {
  background: var(--accent-soft);
}
small {
  color: var(--text-3);
}
.none {
  padding: 6px;
  color: var(--text-3);
  font-size: 12px;
}
</style>
