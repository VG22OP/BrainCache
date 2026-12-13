<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useLibrary, type TreeNode } from '../../knowledge/library'
import KnowledgeIcon from './KnowledgeIcon.vue'
import PageMenu from './PageMenu.vue'
import { usePageActions } from './pageActions'

const props = defineProps<{ node: TreeNode; depth: number; syncStatus: Map<string, 'pending' | 'failed'> }>()
const emit = defineEmits<{ open: [pageId: string]; peek: [pageId: string] }>()

const lib = useLibrary()
const PAGE_SIZE = 200

const key = computed(() => lib.nodeKey(props.node))
const isOpen = computed(() => lib.expanded.has(key.value))
const canExpand = computed(() => lib.hasChildren(props.node))
const loading = computed(() => props.node.kind === 'page' && lib.loadingChildren.has(props.node.page.id))
const active = computed(() => props.node.kind === 'page' && lib.openPageId === props.node.page.id)
const status = computed(() => (props.node.kind === 'page' ? props.syncStatus.get(props.node.page.id) : undefined))

// Children are only computed and rendered for expanded nodes.
const shown = ref(PAGE_SIZE)
const children = computed(() => (isOpen.value ? lib.childrenOf(props.node) : []))
const visible = computed(() => children.value.slice(0, shown.value))

const actions = usePageActions()
const renaming = computed(
  () => props.node.kind === 'page' && actions.renamingPageId.value === props.node.page.id && actions.renamingIn.value === 'tree',
)
const draft = ref('')
const renameEl = ref<HTMLInputElement | null>(null)
watch(renaming, async (on) => {
  if (!on || props.node.kind !== 'page') return
  draft.value = props.node.page.title
  await nextTick()
  renameEl.value?.focus()
  renameEl.value?.select()
})
function commit() {
  if (props.node.kind === 'page' && renaming.value) void actions.commitRename(props.node.page.id, draft.value)
}

function onRow() {
  if (renaming.value) return
  if (props.node.kind === 'group') lib.toggle(props.node)
  else emit('open', props.node.page.id)
}
</script>

<template>
  <li class="node" role="treeitem" :aria-expanded="canExpand ? isOpen : undefined">
    <div
      class="row"
      :class="{ active, group: node.kind === 'group', 'has-menu': node.kind === 'page' }"
      :style="{ paddingLeft: `${6 + depth * 14}px` }"
      :title="node.kind === 'page' ? node.page.title : node.label"
      @click="onRow"
      @dblclick="node.kind === 'page' && !renaming && emit('peek', node.page.id)"
    >
      <button
        v-if="canExpand"
        class="chev"
        :class="{ open: isOpen }"
        :aria-label="isOpen ? 'Collapse' : 'Expand'"
        @click.stop="lib.toggle(node)"
      >
        <svg viewBox="0 0 10 10"><path d="M3.5 2l3 3-3 3" /></svg>
      </button>
      <span v-else class="chev chev--none" />
      <KnowledgeIcon :icon="node.kind === 'page' ? node.page.icon : undefined" :kind="node.kind === 'group' ? 'folder' : 'page'" />
      <input
        v-if="renaming"
        ref="renameEl"
        v-model="draft"
        class="rename"
        aria-label="Page title"
        @click.stop
        @keydown.enter.prevent="commit"
        @keydown.esc.stop="actions.cancelRename()"
        @blur="commit"
      />
      <span v-else class="label">{{ node.kind === 'page' ? node.page.title : node.label }}</span>
      <span v-if="node.kind === 'group'" class="count">{{ node.count }}</span>
      <span v-if="loading" class="spin" aria-label="Loading" />
      <span v-else-if="status" class="dot" :class="status" :title="status === 'failed' ? 'A capture failed to sync' : 'Captures syncing'" />
      <PageMenu
        v-if="node.kind === 'page' && !renaming"
        :url="node.page.url"
        @rename="actions.startRename(node.page.id, 'tree')"
        @delete="actions.deletePage(node.page.id, node.page.title)"
      />
    </div>
    <ul v-if="isOpen && canExpand" role="group">
      <KnowledgeTreeNode
        v-for="c in visible"
        :key="lib.nodeKey(c)"
        :node="c"
        :depth="depth + 1"
        :sync-status="syncStatus"
        @open="emit('open', $event)"
        @peek="emit('peek', $event)"
      />
      <li v-if="!children.length && !loading && node.kind === 'page'" class="none" :style="{ paddingLeft: `${30 + depth * 14}px` }">
        No pages inside
      </li>
      <li v-if="children.length > shown">
        <button class="more" :style="{ marginLeft: `${30 + depth * 14}px` }" @click="shown += PAGE_SIZE">
          Show {{ Math.min(PAGE_SIZE, children.length - shown) }} more
        </button>
      </li>
    </ul>
  </li>
</template>

<style scoped>
ul {
  list-style: none;
  margin: 0;
  padding: 0;
}
.row {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding-right: 8px;
  border-radius: 6px;
  color: var(--text-2);
  font-size: 13px;
  cursor: pointer;
  user-select: none;
}
.row:hover {
  background: var(--hover);
  color: var(--text);
}
.row.active {
  background: var(--accent-soft);
  color: var(--text);
}
.row.group {
  color: var(--text);
  font-weight: 550;
}
.chev {
  flex: none;
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: none;
  color: var(--text-3);
  cursor: pointer;
}
.chev:hover {
  background: var(--border);
}
.chev svg {
  width: 10px;
  height: 10px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  transition: transform 120ms ease;
}
.chev.open svg {
  transform: rotate(90deg);
}
.chev--none {
  cursor: default;
}
.label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.count {
  color: var(--text-3);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--warn);
}
.dot.failed {
  background: var(--danger);
}
.spin {
  flex: none;
  width: 10px;
  height: 10px;
  border: 1.5px solid var(--border-strong);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.none {
  height: 24px;
  color: var(--text-3);
  font-size: 12px;
  line-height: 24px;
}
.more {
  margin: 2px 0 4px;
  padding: 2px 8px;
  border: 0;
  border-radius: 5px;
  background: var(--hover);
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}
.rename {
  flex: 1;
  min-width: 0;
  height: 22px;
  padding: 0 6px;
  border: 1px solid var(--accent);
  border-radius: 5px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
  outline: none;
}
</style>
