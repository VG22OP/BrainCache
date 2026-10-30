<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import CanvasView from './canvas/CanvasView.vue'
import Toolbar from './ui/Toolbar.vue'
import NotionPanel from './ui/NotionPanel.vue'
import FpsMeter from './ui/FpsMeter.vue'
import { useWorkspace } from './stores/workspace'
import { useCanvasView } from './canvas/canvasView'
import { useNotesMode } from './capture/notesMode'
import { syncService } from './sync/syncService'
import { getObjectType } from './canvas/registry'
import { organize } from './layout/organize'
import { openPdf, adoptDocument } from './sources/pdf/pdfjs'

const ws = useWorkspace()
const view = useCanvasView()
const notes = useNotesMode()
const ready = ref(false)
const showNotion = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)
const importing = ref(0)

onMounted(async () => {
  try {
    await ws.load()
    if (ws.canvas) view.setCamera(ws.canvas.camera)
    await syncService.init()
  } catch (e) {
    ws.error = `Could not open your workspace: ${e instanceof Error ? e.message : String(e)}`
  }
  ready.value = true
  window.addEventListener('keydown', onKeyDown)
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKeyDown))

function onKeyDown(e: KeyboardEvent) {
  const t = e.target as HTMLElement
  if (t.closest('input, textarea, [contenteditable]')) return
  if (e.key === 'Escape') {
    if (notes.anchor) notes.clearAnchor()
    else if (notes.enabled) notes.setEnabled(false)
    showNotion.value = false
  } else if ((e.key === 'n' || e.key === 'N') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    notes.setEnabled(!notes.enabled)
  }
}

async function addPdfFiles(files: File[], at?: { x: number; y: number }) {
  const size = getObjectType('pdf').defaultSize
  const base = at ?? (() => {
    const c = view.viewportCenterWorld()
    return { x: c.x - size.w / 2, y: c.y - size.h / 2 }
  })()
  for (const [i, file] of files.entries()) {
    importing.value++
    try {
      const doc = await openPdf(file)
      const fingerprint = doc.fingerprints[0] ?? `${file.name}:${file.size}`
      const obj = await ws.addPdf(file, { x: base.x + i * 40, y: base.y + i * 40 }, fingerprint, doc.numPages)
      if (!adoptDocument(obj.data.sourceId, doc)) doc.loadingTask.destroy()
    } catch (e) {
      ws.error = `Could not open ${file.name}: ${e instanceof Error ? e.message : String(e)}`
    } finally {
      importing.value--
    }
  }
}

function onFilePicked(e: Event) {
  const input = e.target as HTMLInputElement
  const files = [...(input.files ?? [])]
  input.value = ''
  if (files.length) addPdfFiles(files)
}

function addNote() {
  const size = getObjectType('note').defaultSize
  const c = view.viewportCenterWorld()
  ws.addNote({ x: c.x - size.w / 2, y: c.y - size.h / 2 })
}

function bounds() {
  const objs = [...ws.objects.values()]
  if (!objs.length) return null
  const x = Math.min(...objs.map((o) => o.x))
  const y = Math.min(...objs.map((o) => o.y))
  return {
    x,
    y,
    w: Math.max(...objs.map((o) => o.x + o.w)) - x,
    h: Math.max(...objs.map((o) => o.y + o.h)) - y,
  }
}

function fit() {
  const b = bounds()
  if (b) view.fitBounds(b)
}

function runOrganize() {
  const r = document.querySelector('.viewport')!.getBoundingClientRect()
  const positions = organize([...ws.objects.values()], ws.captures, r.width / Math.max(1, r.height))
  view.animatingLayout = true
  ws.updateObjects([...positions].map(([id, p]) => ({ id, ...p })))
  fit()
  setTimeout(() => {
    view.animatingLayout = false
    view.holoScan++ // re-materialize every window in its new spot
  }, 420)
}

const empty = computed(() => ready.value && ws.objects.size === 0)
</script>

<template>
  <div class="app" :class="{ 'notes-on': notes.enabled }">
    <CanvasView @drop-files="addPdfFiles">
      <div v-if="empty" class="empty">
        <strong>Your canvas is empty</strong>
        <span>Drop a PDF anywhere, or</span>
        <button @click="fileInput?.click()">Open a PDF</button>
      </div>
    </CanvasView>

    <Toolbar
      @add-pdf="fileInput?.click()"
      @add-note="addNote"
      @organize="runOrganize"
      @fit="fit"
      @toggle-notion="showNotion = !showNotion"
    />
    <NotionPanel v-if="showNotion" @close="showNotion = false" />

    <div v-if="notes.enabled" class="hint">
      <template v-if="notes.capturing">Capturing…</template>
      <template v-else-if="notes.anchor">Start set. <b>Shift-click</b> where the passage ends · Esc to cancel</template>
      <template v-else>Notes Mode: <b>click</b> where a passage starts, then <b>Shift-click</b> where it ends</template>
    </div>
    <div v-if="importing" class="hint hint--bottom">Opening PDF…</div>

    <div v-if="ws.error" class="toast" role="alert">
      <span>{{ ws.error }}</span>
      <button @click="ws.error = null">Dismiss</button>
    </div>

    <FpsMeter v-if="view.showFps" />
    <input ref="fileInput" type="file" accept="application/pdf,.pdf" multiple hidden @change="onFilePicked" />
  </div>
</template>

<style scoped>
.app {
  position: fixed;
  inset: 0;
}
.app.notes-on::after {
  content: '';
  position: absolute;
  inset: 0;
  border: 2px solid var(--accent);
  pointer-events: none;
  z-index: 36; /* above a full-screen window (35) */
}
.empty {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  color: var(--text-2);
  text-align: center;
  pointer-events: none;
}
.empty strong {
  color: var(--text);
  font-size: 16px;
}
.empty button {
  pointer-events: auto;
  margin-top: 6px;
  padding: 8px 14px;
  border: 0;
  border-radius: 8px;
  background: var(--accent);
  color: var(--accent-text);
  cursor: pointer;
}
.hint {
  position: absolute;
  top: 66px;
  left: 50%;
  transform: translateX(-50%);
  padding: 7px 12px;
  border-radius: 999px;
  background: var(--accent);
  color: var(--accent-text);
  font-size: 12.5px;
  white-space: nowrap;
  box-shadow: var(--shadow-md);
  z-index: 36;
  pointer-events: none;
  max-width: calc(100vw - 32px);
  overflow: hidden;
  text-overflow: ellipsis;
}
.hint--bottom {
  top: auto;
  bottom: 16px;
  background: var(--surface);
  color: var(--text);
  border: 1px solid var(--border);
}
.toast {
  position: absolute;
  bottom: 16px;
  right: 16px;
  max-width: min(440px, calc(100vw - 32px));
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--danger);
  color: #fff;
  font-size: 13px;
  box-shadow: var(--shadow-lg);
  z-index: 60;
}
.toast button {
  border: 0;
  border-radius: 6px;
  padding: 4px 8px;
  background: rgb(255 255 255 / 0.2);
  color: #fff;
  cursor: pointer;
}
</style>
