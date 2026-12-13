<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'

/** The ⋯ button on a sidebar page row: Rename, Open in Notion, Delete. */
const props = defineProps<{ url?: string }>()
const emit = defineEmits<{ rename: []; delete: [] }>()

const open = ref(false)
const btn = ref<HTMLButtonElement | null>(null)
const menu = ref<HTMLElement | null>(null)
const pos = ref({ top: 0, left: 0 })

async function toggle() {
  open.value = !open.value
  if (!open.value || !btn.value) return
  // Fixed position: the sidebar scrolls and would clip an absolute menu.
  const r = btn.value.getBoundingClientRect()
  pos.value = { top: r.bottom + 4, left: Math.max(8, r.right - 168) }
  await nextTick()
  const m = menu.value?.getBoundingClientRect()
  if (m && m.bottom > window.innerHeight - 8) pos.value = { ...pos.value, top: r.top - m.height - 4 }
}

function pick(action: 'rename' | 'delete') {
  open.value = false
  if (action === 'rename') emit('rename')
  else emit('delete')
}

function onDocDown(e: PointerEvent) {
  const t = e.target as Node
  if (!menu.value?.contains(t) && !btn.value?.contains(t)) open.value = false
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') open.value = false
}
watch(open, (v) => {
  if (v) {
    document.addEventListener('pointerdown', onDocDown, true)
    document.addEventListener('keydown', onKey, true)
  } else {
    document.removeEventListener('pointerdown', onDocDown, true)
    document.removeEventListener('keydown', onKey, true)
  }
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocDown, true)
  document.removeEventListener('keydown', onKey, true)
})
</script>

<template>
  <button
    ref="btn"
    class="more-btn"
    :class="{ on: open }"
    title="More"
    aria-label="Page actions"
    aria-haspopup="menu"
    :aria-expanded="open"
    @click.stop="toggle"
    @dblclick.stop
  >
    <svg viewBox="0 0 16 16"><circle cx="3.5" cy="8" r="1.2" /><circle cx="8" cy="8" r="1.2" /><circle cx="12.5" cy="8" r="1.2" /></svg>
  </button>
  <Teleport to="body">
    <div v-if="open" ref="menu" class="page-menu" role="menu" :style="{ top: `${pos.top}px`, left: `${pos.left}px` }" @click.stop>
      <button role="menuitem" @click="pick('rename')">
        <svg viewBox="0 0 16 16"><path d="M10.5 2.5l3 3L6 13H3v-3z" /></svg>
        Rename
      </button>
      <a v-if="props.url" role="menuitem" :href="props.url" target="_blank" rel="noreferrer" @click="open = false">
        <svg viewBox="0 0 16 16"><path d="M9 3h4v4M13 3L7.5 8.5M11 9.5V13H3V5h3.5" /></svg>
        Open in Notion
      </a>
      <div class="sep" />
      <button role="menuitem" class="danger" @click="pick('delete')">
        <svg viewBox="0 0 16 16"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 8.5h5.6l.7-8.5" /></svg>
        Delete
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.more-btn {
  flex: none;
  display: none;
  place-items: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: none;
  color: var(--text-3);
  cursor: pointer;
}
.more-btn svg {
  width: 14px;
  height: 14px;
  fill: currentColor;
}
.more-btn:hover,
.more-btn.on {
  background: var(--border);
  color: var(--text);
}
.page-menu {
  position: fixed;
  z-index: 1000;
  width: 168px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface);
  box-shadow: var(--shadow-lg);
}
.page-menu button,
.page-menu a {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: 6px;
  background: none;
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
  text-decoration: none;
  text-align: left;
  cursor: pointer;
}
.page-menu svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
  opacity: 0.8;
}
.page-menu button:hover,
.page-menu a:hover {
  background: var(--hover);
}
.page-menu .danger {
  color: var(--danger);
}
.sep {
  height: 1px;
  margin: 4px 2px;
  background: var(--border);
}
</style>

<style>
/* Shown when its row is hovered (rows add .has-menu) or the menu is open. */
.has-menu:hover .more-btn,
.has-menu:focus-within .more-btn,
.more-btn.on {
  display: grid;
}
</style>
