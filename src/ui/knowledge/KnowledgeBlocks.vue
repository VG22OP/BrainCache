<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Capture, KnowledgeBlock } from '../../knowledge/models'
import { formatTime } from '../../sources/youtube/url'
import RichText from './RichText'
import KnowledgeIcon from './KnowledgeIcon.vue'

const props = defineProps<{
  blocks: KnowledgeBlock[]
  /** Synced captures by the Notion block they became: those get a jump-to-source link. */
  captures: Map<string, Capture>
}>()
const emit = defineEmits<{ openPage: [externalId: string, title: string]; loadChildren: [blockId: string]; jump: [capture: Capture] }>()

type Item = { kind: 'block'; block: KnowledgeBlock } | { kind: 'list'; ordered: boolean; blocks: KnowledgeBlock[] }

// Consecutive list items become one <ul>/<ol>.
const items = computed<Item[]>(() => {
  const out: Item[] = []
  for (const b of props.blocks) {
    const listType = b.type === 'bulleted' ? false : b.type === 'numbered' ? true : null
    const last = out[out.length - 1]
    if (listType === null) out.push({ kind: 'block', block: b })
    else if (last?.kind === 'list' && last.ordered === listType) last.blocks.push(b)
    else out.push({ kind: 'list', ordered: listType, blocks: [b] })
  }
  return out
})

const openToggles = ref(new Set<string>())
const brokenImages = ref(new Set<string>())

function toggle(b: KnowledgeBlock) {
  const s = new Set(openToggles.value)
  if (s.has(b.id)) s.delete(b.id)
  else {
    s.add(b.id)
    if (b.hasChildren && !b.children) emit('loadChildren', b.id)
  }
  openToggles.value = s
}

function captureLabel(c: Capture) {
  if (c.locator.kind === 'pdf') return `p. ${c.locator.page}`
  if (c.locator.kind === 'youtube') {
    return c.locator.untimed ? 'no timestamp' : formatTime(c.locator.startTime)
  }
  return 'source'
}
</script>

<template>
  <template v-for="item in items" :key="item.kind === 'block' ? item.block.id : item.blocks[0].id">
    <component :is="item.ordered ? 'ol' : 'ul'" v-if="item.kind === 'list'" class="list">
      <li v-for="b in item.blocks" :key="b.id" :class="{ 'is-capture': captures.has(b.id) }">
        <RichText :spans="b.text" />
        <button v-if="captures.has(b.id)" class="jump" :title="`Show in ${captures.get(b.id)!.sourceName}`" @click="emit('jump', captures.get(b.id)!)">
          ↗ {{ captureLabel(captures.get(b.id)!) }}
        </button>
        <KnowledgeBlocks
          v-if="b.children?.length"
          :blocks="b.children"
          :captures="captures"
          @open-page="(id, t) => emit('openPage', id, t)"
          @load-children="emit('loadChildren', $event)"
          @jump="emit('jump', $event)"
        />
      </li>
    </component>

    <template v-else>
      <h1 v-if="item.block.type === 'heading1'"><RichText :spans="item.block.text" /></h1>
      <h2 v-else-if="item.block.type === 'heading2'"><RichText :spans="item.block.text" /></h2>
      <h3 v-else-if="item.block.type === 'heading3'"><RichText :spans="item.block.text" /></h3>
      <p v-else-if="item.block.type === 'paragraph'" :class="{ empty: !item.block.text?.length }"><RichText :spans="item.block.text" /></p>
      <label v-else-if="item.block.type === 'todo'" class="todo" :class="{ done: item.block.checked }">
        <input type="checkbox" :checked="item.block.checked" disabled />
        <span><RichText :spans="item.block.text" /></span>
      </label>
      <blockquote v-else-if="item.block.type === 'quote'"><RichText :spans="item.block.text" /></blockquote>
      <div v-else-if="item.block.type === 'callout'" class="callout">
        <KnowledgeIcon v-if="item.block.icon" :icon="item.block.icon" />
        <div><RichText :spans="item.block.text" /></div>
      </div>
      <pre v-else-if="item.block.type === 'code'" class="code"><code><RichText :spans="item.block.text?.map((s) => ({ text: s.text }))" /></code></pre>
      <hr v-else-if="item.block.type === 'divider'" />
      <div v-else-if="item.block.type === 'toggle'" class="toggle">
        <button class="toggle__head" :aria-expanded="openToggles.has(item.block.id)" @click="toggle(item.block)">
          <span class="tri" :class="{ open: openToggles.has(item.block.id) }">▸</span>
          <RichText :spans="item.block.text" />
        </button>
        <div v-if="openToggles.has(item.block.id)" class="toggle__body">
          <p v-if="item.block.hasChildren && !item.block.children" class="muted">Loading…</p>
          <p v-else-if="!item.block.children?.length" class="muted">Empty toggle</p>
        </div>
      </div>
      <figure v-else-if="item.block.type === 'image'" class="image">
        <img
          v-if="item.block.url && !brokenImages.has(item.block.id)"
          :src="item.block.url"
          alt=""
          loading="lazy"
          @error="brokenImages = new Set(brokenImages).add(item.block.id)"
        />
        <div v-else class="image__missing">Image unavailable (offline, or its Notion link expired)</div>
        <figcaption v-if="item.block.text?.length"><RichText :spans="item.block.text" /></figcaption>
      </figure>
      <button v-else-if="item.block.type === 'childPage'" class="child" @click="emit('openPage', item.block.pageId!, item.block.title ?? 'Untitled')">
        <KnowledgeIcon kind="page" />
        <span>{{ item.block.title }}</span>
      </button>
      <p v-else class="unsupported">{{ item.block.title }} — open in Notion to see this block</p>

      <!-- Children of non-list blocks (callouts, quotes, opened toggles) -->
      <div
        v-if="item.block.children?.length && (item.block.type !== 'toggle' || openToggles.has(item.block.id))"
        class="nested"
        :class="{ 'toggle__body': item.block.type === 'toggle' }"
      >
        <KnowledgeBlocks
          :blocks="item.block.children"
          :captures="captures"
          @open-page="(id, t) => emit('openPage', id, t)"
          @load-children="emit('loadChildren', $event)"
          @jump="emit('jump', $event)"
        />
      </div>
    </template>
  </template>
</template>

<style scoped>
h1,
h2,
h3 {
  margin: 1.4em 0 0.4em;
  line-height: 1.25;
  letter-spacing: -0.01em;
}
h1 {
  font-size: 1.7em;
}
h2 {
  font-size: 1.35em;
}
h3 {
  font-size: 1.12em;
}
p {
  margin: 0.35em 0;
  line-height: 1.6;
}
p.empty {
  min-height: 0.8em;
}
.list {
  margin: 0.3em 0;
  padding-left: 1.5em;
  line-height: 1.6;
}
.list li {
  margin: 0.15em 0;
}
.list li.is-capture::marker {
  color: var(--accent);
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
  vertical-align: 1px;
  cursor: pointer;
}
.jump:hover {
  border-color: var(--accent);
}
blockquote {
  margin: 0.6em 0;
  padding: 0.1em 0 0.1em 14px;
  border-left: 3px solid var(--border-strong);
  line-height: 1.6;
}
.callout {
  display: flex;
  gap: 10px;
  margin: 0.6em 0;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  line-height: 1.55;
}
.code {
  margin: 0.6em 0;
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  overflow-x: auto;
  font: 13px/1.5 ui-monospace, 'Cascadia Mono', Consolas, monospace;
}
:deep(code) {
  padding: 0.1em 0.3em;
  border-radius: 4px;
  background: var(--hover);
  font: 0.9em ui-monospace, 'Cascadia Mono', Consolas, monospace;
}
.code :deep(code) {
  padding: 0;
  background: none;
}
:deep(a) {
  color: var(--accent);
}
hr {
  margin: 1.2em 0;
  border: 0;
  border-top: 1px solid var(--border);
}
.todo {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  margin: 0.25em 0;
  line-height: 1.6;
}
.todo input {
  margin-top: 0.45em;
}
.todo.done span {
  color: var(--text-3);
  text-decoration: line-through;
}
.toggle__head {
  display: flex;
  gap: 6px;
  align-items: baseline;
  width: 100%;
  margin: 0.25em 0;
  padding: 2px 4px;
  border: 0;
  border-radius: 5px;
  background: none;
  color: inherit;
  font: inherit;
  line-height: 1.6;
  text-align: left;
  cursor: pointer;
}
.toggle__head:hover {
  background: var(--hover);
}
.tri {
  display: inline-block;
  color: var(--text-3);
  transition: transform 120ms ease;
}
.tri.open {
  transform: rotate(90deg);
}
.toggle__body,
.nested {
  padding-left: 1.4em;
}
.image {
  margin: 0.8em 0;
}
.image img {
  max-width: 100%;
  border-radius: 6px;
}
.image__missing {
  padding: 18px;
  border: 1px dashed var(--border-strong);
  border-radius: 8px;
  color: var(--text-3);
  font-size: 13px;
  text-align: center;
}
figcaption {
  margin-top: 4px;
  color: var(--text-3);
  font-size: 13px;
}
.child {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0.25em 0;
  padding: 3px 6px;
  border: 0;
  border-radius: 5px;
  background: none;
  color: var(--text);
  font: inherit;
  text-decoration: underline;
  text-decoration-color: var(--border-strong);
  text-underline-offset: 3px;
  cursor: pointer;
}
.child:hover {
  background: var(--hover);
}
.unsupported,
.muted {
  color: var(--text-3);
  font-size: 13px;
}
</style>
