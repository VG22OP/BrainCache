<script setup lang="ts">
import { computed } from 'vue'
import { useCanvasView } from '../canvas/canvasView'
import { useNotesMode } from '../capture/notesMode'
import { syncService } from '../sync/syncService'

const emit = defineEmits<{
  addPdf: []
  addYouTube: []
  addNote: []
  organize: []
  fit: []
  toggleNotion: []
}>()

const view = useCanvasView()
const notes = useNotesMode()

const zoomPct = computed(() => `${Math.round(view.camera.zoom * 100)}%`)
const notion = computed(() => {
  const c = syncService.state.connections.get('notion')
  if (!c?.destination) return { cls: 'off', label: 'Connect Notion' }
  if (!syncService.state.serverReachable || syncService.state.reconnectNeeded.has('notion'))
    return { cls: 'warn', label: 'Notion' }
  return { cls: 'on', label: 'Notion' }
})

function zoomBy(f: number) {
  const r = document.querySelector('.viewport')!.getBoundingClientRect()
  view.zoomAt(r.left + r.width / 2, r.top + r.height / 2, view.camera.zoom * f)
}
</script>

<template>
  <div class="toolbar" @pointerdown.stop>
    <div class="brand">BrainCache</div>
    <div class="group">
      <button title="Add a PDF from your computer" @click="emit('addPdf')">+ PDF</button>
      <button title="Add a YouTube video" @click="emit('addYouTube')">+ YouTube</button>
      <button title="Add an empty note" @click="emit('addNote')">+ Note</button>
    </div>
    <button
      class="notes-mode"
      :class="{ on: notes.enabled }"
      title="Notes Mode (N): click where text starts, Shift-click where it ends"
      :aria-pressed="notes.enabled"
      @click="notes.setEnabled(!notes.enabled)"
    >
      <span class="dot" />Notes Mode
    </button>
    <button title="Arrange everything into a clean layout" @click="emit('organize')">Organize</button>
    <div class="spacer" />
    <div class="group zoom">
      <button title="Zoom out" @click="zoomBy(1 / 1.2)">−</button>
      <button class="pct" title="Fit everything" @click="emit('fit')">{{ zoomPct }}</button>
      <button title="Zoom in" @click="zoomBy(1.2)">+</button>
    </div>
    <label class="toggle" title="Placeholder-render other heavy windows while dragging">
      <input v-model="view.perfModeEnabled" type="checkbox" />Drag perf mode
    </label>
    <label class="toggle" title="Show frame rate">
      <input v-model="view.showFps" type="checkbox" />FPS
    </label>
    <button class="notion" :class="notion.cls" @click="emit('toggleNotion')"><span class="dot" />{{ notion.label }}</button>
  </div>
</template>

<style scoped>
.toolbar {
  position: absolute;
  top: 12px;
  left: 12px;
  right: 12px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: var(--shadow-md);
  z-index: 30;
  overflow-x: auto;
  scrollbar-width: none;
}
.brand {
  padding: 0 8px 0 6px;
  font-weight: 650;
  letter-spacing: -0.01em;
  white-space: nowrap;
}
.group {
  display: flex;
  gap: 2px;
}
.spacer {
  flex: 1;
}
button {
  height: 30px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--text);
  font-size: 13px;
  white-space: nowrap;
  cursor: pointer;
}
button:hover {
  background: var(--hover);
}
.pct {
  min-width: 54px;
  font-variant-numeric: tabular-nums;
  color: var(--text-2);
}
.dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  margin-right: 7px;
  border-radius: 50%;
  background: var(--text-3);
  vertical-align: 1px;
}
.notes-mode {
  border-color: var(--border);
  font-weight: 550;
}
.notes-mode.on {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-text);
}
.notes-mode.on .dot {
  background: var(--accent-text);
}
.notion.on .dot {
  background: var(--ok);
}
.notion.warn .dot {
  background: var(--warn);
}
.toggle {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--text-2);
  white-space: nowrap;
  cursor: pointer;
  padding: 0 4px;
}
</style>
