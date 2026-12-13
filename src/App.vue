<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import CanvasView from './canvas/CanvasView.vue'
import Toolbar from './ui/Toolbar.vue'
import NotionPanel from './ui/NotionPanel.vue'
import { useWorkspace } from './stores/workspace'
import { useCanvasView } from './canvas/canvasView'
import { useNotesMode } from './capture/notesMode'
import { syncService } from './sync/syncService'
import { momentQueue } from './sources/youtube/momentQueue'
import { getObjectType } from './canvas/registry'
import { organize } from './layout/organize'
import { openPdf, adoptDocument } from './sources/pdf/pdfjs'
import { findYouTubeObject, isEditableTarget, placeAt, youtubeUrlFromText } from './sources/youtube/paste'
import { setPortalRoot } from './sources/youtube/playerPortal'
import KnowledgeSidebar from './ui/knowledge/KnowledgeSidebar.vue'
import PageReader from './ui/knowledge/PageReader.vue'
import TopicPage from './ui/knowledge/TopicPage.vue'
import { useLibrary } from './knowledge/library'
import { useTopicView } from './knowledge/topicView'
import { readerMode, sideWidth, saveSideWidth, SIDE_MIN } from './knowledge/readerMode'
import type { CanvasObject, Capture, ID } from './knowledge/models'

const ws = useWorkspace()
const view = useCanvasView()
const notes = useNotesMode()
const lib = useLibrary()
const { openTopicId, openTopic, closeTopic } = useTopicView()
const ready = ref(false)
const showNotion = ref(false)
const settingsTab = ref<'notion' | 'ai'>('notion')
function onOpenSettings(e: Event) {
  settingsTab.value = (e as CustomEvent).detail === 'ai' ? 'ai' : 'notion'
  showNotion.value = true
}
const fileInput = ref<HTMLInputElement | null>(null)
const importing = ref(0)
/** Transform-free layer where embedded YouTube players live; see playerPortal.ts. */
const playerPortalEl = ref<HTMLElement | null>(null)

onMounted(async () => {
  setPortalRoot(playerPortalEl.value)
  try {
    await ws.load()
    if (ws.canvas) view.setCamera(ws.canvas.camera)
    await syncService.init()
    // Resume Store moment processing left over from the last session.
    momentQueue.init()
    // Cached library renders now; Notion is asked in the background.
    await lib.init()
  } catch (e) {
    ws.error = `Could not open your workspace: ${e instanceof Error ? e.message : String(e)}`
  }
  ready.value = true
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('paste', onPaste)
  window.addEventListener('hashchange', syncRoute)
  window.addEventListener('bc:open-settings', onOpenSettings)
  syncRoute()
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeyDown)
  window.removeEventListener('paste', onPaste)
  window.removeEventListener('hashchange', syncRoute)
  window.removeEventListener('bc:open-settings', onOpenSettings)
  setPortalRoot(null)
})

// ---------- Routing: #/page/<id> shows the reader; anything else, the canvas ----------
// The canvas stays mounted underneath, so PDFs never reload when switching.
let inAppDepth = 0
const pageHints = new Map<ID, { title?: string }>()

function syncRoute() {
  const page = location.hash.match(/^#\/page\/(.+)$/)
  const topic = location.hash.match(/^#\/topic\/(.+)$/)
  if (page) {
    const id = decodeURIComponent(page[1])
    readerMode.value = 'full'
    if (openTopicId.value) closeTopic()
    if (id !== lib.openPageId) void lib.openPage(id, pageHints.get(id))
  } else if (topic) {
    const id = decodeURIComponent(topic[1])
    if (lib.openPageId) lib.closePage()
    if (id !== openTopicId.value) openTopic(id)
  } else {
    if (lib.openPageId) lib.closePage()
    if (openTopicId.value) closeTopic()
  }
}

function openPage(id: ID, title?: string) {
  if (title) pageHints.set(id, { title })
  // While the side panel is open, pages load into it instead.
  if (sideOpen.value) {
    void lib.openPage(id, pageHints.get(id))
    return
  }
  showNotion.value = false
  inAppDepth++
  location.hash = `#/page/${encodeURIComponent(id)}`
}

// ---------- Side panel (double-click a page) ----------
const sideOpen = computed(() => !!lib.openPageId && readerMode.value === 'side')
/** The page covers the canvas (full reader or topic): canvas shortcuts are off. */
const covered = computed(() => (!!lib.openPageId && readerMode.value === 'full') || !!openTopicId.value)

function peekPage(id: ID) {
  showNotion.value = false
  if (openTopicId.value) closeTopic()
  readerMode.value = 'side'
  // Leave the full-page route without a hashchange (that would close the page).
  if (location.hash) {
    inAppDepth = 0
    history.replaceState(null, '', location.pathname + location.search)
  }
  if (id !== lib.openPageId) void lib.openPage(id, pageHints.get(id))
}
function closeSide() {
  lib.closePage()
  readerMode.value = 'full'
}
function expandSide() {
  const id = lib.openPageId
  if (!id) return
  readerMode.value = 'full'
  inAppDepth = 1
  location.hash = `#/page/${encodeURIComponent(id)}`
}
function startSideResize(e: PointerEvent) {
  e.preventDefault()
  const el = e.currentTarget as HTMLElement
  el.setPointerCapture(e.pointerId)
  const startX = e.clientX
  const startW = sideWidth.value
  const move = (ev: PointerEvent) => {
    // The panel sits left of the sidebar, so dragging left widens it.
    const max = Math.max(SIDE_MIN, window.innerWidth * 0.7)
    sideWidth.value = Math.min(max, Math.max(SIDE_MIN, startW + (startX - ev.clientX)))
  }
  const up = () => {
    el.removeEventListener('pointermove', move)
    el.removeEventListener('pointerup', up)
    el.removeEventListener('pointercancel', up)
    saveSideWidth()
  }
  el.addEventListener('pointermove', move)
  el.addEventListener('pointerup', up)
  el.addEventListener('pointercancel', up)
}

function openTopicPage(id: ID) {
  showNotion.value = false
  inAppDepth++
  location.hash = `#/topic/${encodeURIComponent(id)}`
}

// The reader can also close on its own (library switched); drop the stale URL.
watch(
  () => lib.openPageId,
  (id) => {
    if (!id && location.hash.startsWith('#/page/')) {
      inAppDepth = 0
      history.replaceState(null, '', location.pathname + location.search)
    }
  },
)
watch(openTopicId, (id) => {
  if (!id && location.hash.startsWith('#/topic/')) {
    inAppDepth = 0
    history.replaceState(null, '', location.pathname + location.search)
  }
})

// Switching canvas: restore that canvas's own view.
watch(
  () => ws.canvas?.id,
  (id, prev) => {
    if (prev && id && ws.canvas) view.setCamera(ws.canvas.camera)
  },
  // Sync, so a jump to a window on that canvas can pan after this.
  { flush: 'sync' },
)

function openCanvas() {
  if (sideOpen.value && !openTopicId.value) return
  if (!lib.openPageId && !openTopicId.value) return
  inAppDepth = 0
  location.hash = ''
}

function back() {
  if (inAppDepth > 1) {
    inAppDepth--
    history.back()
  } else openCanvas()
}

/** Close the reader and bring a canvas object into view. */
function focusObject(objectId: ID) {
  openCanvas()
  const o = ws.objects.get(objectId)
  if (!o) return
  ws.bringToFront(o.id)
  view.fitBounds({ x: o.x, y: o.y, w: o.w, h: o.h })
}

/** Find or recreate the canvas window for a stored source. */
async function ensureSourceObject(sourceId: ID): Promise<CanvasObject | undefined> {
  const holds = (o: CanvasObject) => (o.type === 'pdf' || o.type === 'youtube') && o.data.sourceId === sourceId
  const existing = [...ws.objects.values()].find(holds)
  if (existing) return existing
  // Open on another canvas? Go there rather than duplicating the window.
  const elsewhere = await ws.findSourceCanvas(sourceId)
  if (elsewhere) {
    await ws.switchCanvas(elsewhere)
    const there = [...ws.objects.values()].find(holds)
    if (there) return there
  }
  const source = ws.sources.get(sourceId)
  if (!source) return undefined
  const size = getObjectType(source.type).defaultSize
  const center = view.viewportCenterWorld()
  const at = { x: center.x - size.w / 2, y: center.y - size.h / 2 }
  return source.type === 'pdf' ? ws.addPdfObject(sourceId, at) ?? undefined : ws.addYouTubeObject(sourceId, at) ?? undefined
}

/** From a capture in the reader to its exact place in the source. */
async function jumpToCapture(c: Capture) {
  const obj = await ensureSourceObject(c.sourceId)
  if (!obj) {
    ws.error = ws.sources.has(c.sourceId)
      ? `Could not open “${c.sourceName}”.`
      : `“${c.sourceName}” isn’t available in this workspace.`
    return
  }
  focusObject(obj.id)
  notes.revealCapture(c.sourceId, c.locator)
}

/** From a topic's source list to its canvas window. */
async function openSource(sourceId: ID) {
  const obj = await ensureSourceObject(sourceId)
  if (!obj) {
    ws.error = 'That source isn’t available in this workspace.'
    return
  }
  focusObject(obj.id)
}

/** Bring an object forward, panning only when it is outside the viewport. */
function ensureVisible(o: CanvasObject) {
  ws.bringToFront(o.id)
  const r = view.viewportRect()
  const z = view.camera.zoom
  const left = view.camera.x + o.x * z
  const top = view.camera.y + o.y * z
  if (left < 0 || top < 0 || left + o.w * z > r.width || top + o.h * z > r.height) {
    view.fitBounds({ x: o.x, y: o.y, w: o.w, h: o.h })
  }
}

/**
 * Paste a YouTube URL anywhere on the canvas. Fields keep normal paste
 * behaviour; only the canvas turns a URL into a window.
 */
function onPaste(e: ClipboardEvent) {
  if (covered.value) return
  if (isEditableTarget(e.target)) return
  if (document.querySelector('.frame.is-maximized, .frame.is-maximized-in-world')) return
  const text = e.clipboardData?.getData('text/plain') ?? ''
  const hit = youtubeUrlFromText(text)
  if (!hit) return
  e.preventDefault()
  const existing = findYouTubeObject(ws.objects.values(), ws.sources, hit.videoId)
  if (existing) {
    ensureVisible(existing)
    return
  }
  const size = getObjectType('youtube').defaultSize
  const pointer = view.getPointer()
  const world = pointer ? view.screenToWorld(pointer.x, pointer.y) : view.viewportCenterWorld()
  const at = placeAt(world, size, [...ws.objects.values()])
  void ws.addYouTube(hit.videoId, hit.url, at).then((obj) => {
    if (obj) ws.bringToFront(obj.id)
  })
}

function onKeyDown(e: KeyboardEvent) {
  const t = e.target as HTMLElement
  if (t.closest('input, textarea, [contenteditable]')) return
  if (e.key === 'Escape' && sideOpen.value && !showNotion.value && !notes.anchor) {
    closeSide()
    return
  }
  if (e.key === 'Escape' && covered.value && !showNotion.value) {
    // Esc leaves the reader for the current canvas, however many pages deep (Back steps one page).
    openCanvas()
    return
  }
  if (covered.value) return // canvas shortcuts don't apply while reading
  if ((e.key === 'Delete' || e.key === 'Backspace') && ws.selectedId && !e.ctrlKey && !e.metaKey && !e.altKey) {
    // Selected window (click its header or body) → remove it; Undo is offered.
    e.preventDefault()
    ws.removeObject(ws.selectedId)
    return
  }
  if ((e.key === 'z' || e.key === 'Z') && (e.ctrlKey || e.metaKey) && !e.shiftKey && ws.lastRemoved) {
    e.preventDefault()
    undoRemove()
    return
  }
  if (e.key === 'Escape') {
    ws.select(null)
    if (notes.anchor) notes.clearAnchor()
    else if (notes.enabled) notes.setEnabled(false)
    showNotion.value = false
  } else if ((e.key === 'n' || e.key === 'N') && !e.ctrlKey && !e.metaKey && !e.altKey) {
    notes.setEnabled(!notes.enabled)
  }
}

// ---------- Undo for a removed window ----------
const removedLabel = computed(() => {
  const o = ws.lastRemoved
  return o ? `${getObjectType(o.type).label} window removed` : ''
})
let removedTimer: number | undefined
watch(
  () => ws.lastRemoved,
  (o) => {
    clearTimeout(removedTimer)
    if (o) removedTimer = window.setTimeout(() => (ws.lastRemoved = null), 8000)
  },
)
function undoRemove() {
  const o = ws.lastRemoved
  if (!o) return
  ws.restoreObject(o)
  ws.select(o.id)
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
  <div class="app" :class="{ 'notes-on': notes.enabled && !covered }">
    <KnowledgeSidebar
      @open-page="openPage"
      @open-topic="openTopicPage"
      @open-canvas="openCanvas"
      @peek-page="peekPage"
      @open-settings="settingsTab = 'notion'; showNotion = !showNotion"
    />
    <aside v-if="sideOpen" class="side-dock" :style="{ width: `${sideWidth}px` }">
      <div class="side-dock__handle" title="Drag to resize" @pointerdown="startSideResize" />
      <PageReader
        mode="side"
        @back="closeSide"
        @expand="expandSide"
        @open-page="openPage"
        @open-source="openSource"
        @jump="jumpToCapture"
      />
    </aside>
    <main class="main">
    <CanvasView @drop-files="addPdfFiles">
      <div v-if="empty" class="empty">
        <strong>Your canvas is empty</strong>
        <span>Drop a PDF anywhere, or paste a YouTube link.</span>
        <span class="empty__hint">Copy a YouTube URL and press Ctrl+V anywhere on the canvas.</span>
        <button @click="fileInput?.click()">Open a PDF</button>
      </div>
    </CanvasView>

    <div ref="playerPortalEl" class="player-portal" />

    <Toolbar
      v-show="!covered"
      @add-pdf="fileInput?.click()"
      @add-note="addNote"
      @organize="runOrganize"
      @fit="fit"
      @toggle-notion="settingsTab = 'notion'; showNotion = !showNotion"
    />
    <PageReader
      v-if="lib.openPageId && !sideOpen"
      @back="back"
      @open-page="openPage"
      @open-source="openSource"
      @jump="jumpToCapture"
    />
    <TopicPage
      v-if="openTopicId"
      @back="back"
      @jump="jumpToCapture"
      @open-source="openSource"
    />
    <NotionPanel v-if="showNotion" :key="settingsTab" :initial-tab="settingsTab" @close="showNotion = false" />

    <div v-if="notes.enabled && !covered" class="hint" role="status">
      <template v-if="notes.capturing">Capturing…</template>
      <template v-else-if="notes.anchor">Start set. <b>Shift-click</b> where the passage ends · Esc to cancel</template>
      <template v-else>Notes Mode: <b>click</b> where a passage starts, then <b>Shift-click</b> where it ends</template>
    </div>
    <div v-if="importing" class="hint hint--bottom" role="status">Opening PDF…</div>

    <div v-if="ws.lastRemoved && !ws.error" class="toast toast--info" role="status">
      <span class="toast__text">{{ removedLabel }}</span>
      <button @click="undoRemove">Undo <kbd>Ctrl Z</kbd></button>
      <button aria-label="Dismiss" @click="ws.lastRemoved = null">×</button>
    </div>
    <div v-if="ws.error" class="toast" role="alert">
      <span class="toast__text">{{ ws.error }}</span>
      <button @click="ws.error = null">Dismiss</button>
    </div>

    <input ref="fileInput" type="file" accept="application/pdf,.pdf" multiple hidden @change="onFilePicked" />
    </main>
  </div>
</template>

<style scoped>
.app {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: row-reverse;
}
/* Page opened by double-click: beside the canvas, left of the sidebar. */
.side-dock {
  position: relative;
  flex: none;
  min-width: 320px;
  max-width: 70vw;
  border-left: 1px solid var(--border);
  border-right: 1px solid var(--border);
  background: var(--surface);
}
.side-dock__handle {
  position: absolute;
  top: 0;
  bottom: 0;
  left: -4px;
  width: 8px;
  z-index: 40;
  cursor: col-resize;
}
.side-dock__handle:hover,
.side-dock__handle:active {
  background: linear-gradient(to right, transparent 3px, var(--accent) 3px, var(--accent) 5px, transparent 5px);
}
/* The canvas area: toolbar, reader and overlays are positioned inside it. */
.main {
  position: relative;
  flex: 1;
  min-width: 0;
  overflow: hidden;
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
  gap: var(--space-2);
  max-width: 420px;
  color: var(--text-2);
  text-align: center;
  pointer-events: none;
}
.empty strong {
  color: var(--text);
  font-size: var(--text-h4);
  font-weight: 500;
  text-wrap: balance;
}
.empty span {
  font-size: var(--text-small);
  line-height: 1.55;
}
.empty__hint {
  color: var(--text-3);
  font-size: var(--text-caption);
}
.empty button {
  pointer-events: auto;
  margin-top: var(--space-2);
  padding: 8px 14px;
  border: 0;
  border-radius: var(--radius-medium);
  background: var(--accent);
  color: var(--accent-text);
  cursor: pointer;
}
.empty button:hover {
  background: var(--accent-strong);
}
.hint {
  position: absolute;
  top: 66px;
  left: 50%;
  transform: translateX(-50%);
  padding: 7px 12px;
  border-radius: var(--radius-full);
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
  animation: hint-in var(--duration-base) var(--ease-out) both;
}
.hint--bottom {
  top: auto;
  bottom: var(--space-4);
  background: var(--surface);
  color: var(--text);
  border: 1px solid var(--border);
}
@keyframes hint-in {
  from {
    opacity: 0;
    transform: translate(-50%, -4px);
  }
  to {
    opacity: 1;
    transform: translate(-50%, 0);
  }
}
.toast {
  position: absolute;
  bottom: var(--space-4);
  right: var(--space-4);
  max-width: min(440px, calc(100vw - 32px));
  display: flex;
  gap: var(--space-2);
  align-items: center;
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--border);
  border-left: 4px solid var(--danger);
  border-radius: var(--radius-large);
  background: var(--surface);
  color: var(--text);
  font-size: var(--text-small);
  box-shadow: var(--shadow-pop);
  z-index: 60;
  animation: toast-in var(--duration-base) var(--ease-out) both;
}
.toast--info {
  border-left-color: var(--accent);
}
.toast kbd {
  margin-left: 4px;
  color: var(--text-3);
  font: inherit;
  font-size: 11px;
}
.toast__text {
  flex: 1;
  min-width: 0;
}
.toast button {
  flex: none;
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  padding: 4px 8px;
  background: transparent;
  color: var(--text-2);
  cursor: pointer;
}
.toast button:hover {
  background: var(--hover);
  color: var(--text);
}
@keyframes toast-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
</style>
