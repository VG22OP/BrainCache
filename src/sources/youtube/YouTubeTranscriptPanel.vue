<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { Capture, CleanParagraph, TranscriptSegment, YouTubeTranscript } from '../../knowledge/models'
import { captureSyncNotice } from '../../sync/captureSyncStatus'
import { syncService } from '../../sync/syncService'
import { formatTime } from './url'
import { paragraphAtTime, segmentIndexAtTime } from './playback'
import type { DomPosition } from './selection'
import { openAiSettings, useAiStatus } from '../../ui/aiStatus'

const props = defineProps<{
  transcript: YouTubeTranscript | null
  loading: boolean
  error: string | null
  /** Gemini is generating a transcript automatically (captions failed). */
  aiLoading: boolean
  /** Why automatic generation failed; manual import is the fallback then. */
  aiError: string | null
  viewMode: 'clean' | 'raw'
  cleanParagraphs: CleanParagraph[]
  capturedSegmentIds: Set<string>
  activeSegmentIds: Set<string>
  captureBySegment: Map<string, Capture>
  captures: Capture[]
  videoUrl: string
  currentTime: number
  notesEnabled: boolean
}>()

const emit = defineEmits<{
  'update:viewMode': [mode: 'clean' | 'raw']
  language: [code: string]
  retry: []
  import: []
  paste: []
  'import-file': []
  seek: [seconds: number]
  point: [event: PointerEvent]
  selection: [payload: { a: DomPosition; b: DomPosition }]
  'delete-capture': [captureId: string]
}>()

const hoveredCaptureId = ref<string | null>(null)

/** Why the captures for this video are or are not in Notion, in one line. */
const syncNotice = computed(() =>
  captureSyncNotice(
    props.captures,
    syncService.state.records,
    syncService.state.connections.get('notion'),
  ),
)

function retryFailed() {
  for (const c of props.captures) {
    if (syncService.state.records.get(c.id)?.status === 'failed') void syncService.retry(c.id)
  }
}

function syncLocal() {
  for (const c of props.captures) {
    if (!syncService.state.records.get(c.id)) void syncService.enqueue(c.id)
  }
}

// ---------- Playback follow ----------
// Declared before the follow computeds: the `watch` below evaluates
// `activeRawIndex` during setup, so `segments` must already exist when this
// panel mounts while a timed transcript is already loaded (e.g. opening a
// video whose transcript was imported earlier).
const segments = computed<TranscriptSegment[]>(() => props.transcript?.segments ?? [])
const tracks = computed(() => props.transcript?.tracks ?? [])

const listEl = ref<HTMLElement | null>(null)
const followMode = ref(true)
let autoScrolling = false

const timed = computed(() => props.transcript?.status === 'ok' && !props.transcript.untimed)

const activeParagraphId = computed(() => {
  if (!timed.value) return null
  return paragraphAtTime(props.cleanParagraphs, props.currentTime)?.id ?? null
})

const activeRawIndex = computed(() =>
  timed.value ? segmentIndexAtTime(segments.value, props.currentTime) : -1,
)

function scrollToActive() {
  if (!followMode.value || !listEl.value) return
  const el = listEl.value.querySelector<HTMLElement>('.playing')
  if (!el) return
  autoScrolling = true
  el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  window.setTimeout(() => (autoScrolling = false), 600)
}

watch([activeParagraphId, activeRawIndex], () => nextTick(scrollToActive))

function onListScroll() {
  selectionAction.value = null
  if (autoScrolling) return
  followMode.value = false
}

function resumeFollow() {
  followMode.value = true
  scrollToActive()
}

// ---------- Precise selection ----------
const tpEl = ref<HTMLElement | null>(null)
const selectionAction = ref<{ a: DomPosition; b: DomPosition; x: number; y: number } | null>(null)

function domPosition(node: Node, offset: number): DomPosition | null {
  const el = (node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement))?.closest<HTMLElement>(
    '[data-clean-index], [data-segment-index]',
  )
  if (!el) return null
  const textEl = el.querySelector<HTMLElement>('.tp__text') ?? el
  if (!textEl.contains(node)) return null
  const range = document.createRange()
  range.selectNodeContents(textEl)
  range.setEnd(node, offset)
  const chars = range.toString().length
  if (el.dataset.cleanIndex != null) {
    return { kind: 'clean', index: Number(el.dataset.cleanIndex), offset: chars }
  }
  return { kind: 'raw', index: Number(el.dataset.segmentIndex), offset: chars }
}

function onSelectionEnd() {
  if (props.notesEnabled) {
    selectionAction.value = null
    return
  }
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || !sel.rangeCount || !sel.toString().trim()) {
    selectionAction.value = null
    return
  }
  const range = sel.getRangeAt(0)
  const a = domPosition(range.startContainer, range.startOffset)
  const b = domPosition(range.endContainer, range.endOffset)
  const panel = tpEl.value?.getBoundingClientRect()
  if (!a || !b || !panel) {
    selectionAction.value = null
    return
  }
  const rect = range.getBoundingClientRect()
  selectionAction.value = {
    a,
    b,
    x: Math.max(8, Math.min(panel.width - 8, rect.left + rect.width / 2 - panel.left)),
    y: Math.max(8, rect.top - panel.top - 6),
  }
}

function saveSelection() {
  if (!selectionAction.value) return
  emit('selection', { a: selectionAction.value.a, b: selectionAction.value.b })
  selectionAction.value = null
  window.getSelection()?.removeAllRanges()
}

const hasTranscript = computed(() => props.transcript?.status === 'ok' && segments.value.length > 0)

/** This transcript was generated by Gemini, not copied from captions. */
const aiTranscript = computed(() => props.transcript?.source === 'ai')

/**
 * Classification-aware copy for the unavailable state. The automatic chain
 * (captions, then Gemini) is the primary path, so Retry leads; manual import
 * reads as the fallback it now is.
 */
// Automatic transcripts need Gemini (it watches the video); a text-only key like Groq can't.
const aiStatus = useAiStatus()
const geminiProblem = computed(() => {
  const g = aiStatus.value?.gemini
  if (!g) return null
  if (!g.configured) return 'Automatic transcripts need a Gemini API key, and none is set.'
  if (g.keyLooksValid === false) return 'Automatic transcripts need a Gemini API key. The one set now isn’t valid (Gemini keys start with “AIza”).'
  return null
})

const unavailable = computed(() => {
  const status = props.transcript && props.transcript.status !== 'ok' ? props.transcript.status : null
  const aiFailed = !!props.aiError
  if (status === 'no_captions') {
    return {
      title: aiFailed ? 'Automatic transcription failed' : 'No caption track',
      lead: aiFailed
        ? `${props.aiError} Retry to generate the transcript again, or import a transcript file (.srt / .vtt) from another tool below.`
        : 'This video has no captions on YouTube. Retry generates a timestamped transcript with Gemini; you can also import a transcript file (.srt / .vtt) from another tool below.',
      steps: false,
    }
  }
  if (status === 'blocked') {
    return {
      title: aiFailed ? 'Automatic transcription failed' : 'Transcript unavailable',
      lead: aiFailed
        ? `${props.aiError} Retry to generate the transcript again, or copy the captions from YouTube yourself below.`
        : 'YouTube blocked the server-side caption download, so BrainCache cannot fetch this video’s captions. Retry generates a timestamped transcript with Gemini; copying the captions from YouTube yourself remains the fallback:',
      steps: true,
    }
  }
  return {
    title: 'Transcript unavailable',
    lead: props.error ?? 'BrainCache could not retrieve captions for this video.',
    steps: true,
  }
})
const hoveredFirstSegmentId = computed(() => {
  const id = hoveredCaptureId.value
  if (!id) return null
  for (const [segmentId, capture] of props.captureBySegment) {
    if (capture.id === id) return segmentId
  }
  return null
})

function captureForIds(ids: string[]): Capture | undefined {
  for (const id of ids) {
    const c = props.captureBySegment.get(id)
    if (c) return c
  }
  return undefined
}

function paragraphCaptured(p: CleanParagraph): boolean {
  return p.segmentIds.some((id) => props.capturedSegmentIds.has(id))
}

function paragraphActive(p: CleanParagraph): boolean {
  return p.segmentIds.some((id) => props.activeSegmentIds.has(id))
}

function segmentCaptured(s: TranscriptSegment): boolean {
  return props.capturedSegmentIds.has(s.id)
}

function segmentActive(s: TranscriptSegment): boolean {
  return props.activeSegmentIds.has(s.id)
}

function onHover(ids: string[]) {
  if (!props.notesEnabled) {
    hoveredCaptureId.value = null
    return
  }
  hoveredCaptureId.value = captureForIds(ids)?.id ?? null
}

function onPointerDown(e: PointerEvent) {
  if (!props.notesEnabled || e.button !== 0) return
  e.preventDefault()
  window.getSelection()?.removeAllRanges()
  emit('point', e)
}

function onLanguage(e: Event) {
  const code = (e.target as HTMLSelectElement).value
  if (code) emit('language', code)
}

function delay(i: number) {
  return `${Math.min(i, 12) * 18}ms`
}
</script>

<template>
  <div
    ref="tpEl"
    class="tp"
    @pointerdown="onPointerDown"
    @pointerup="onSelectionEnd"
    @pointerleave="hoveredCaptureId = null"
  >
    <div class="tp__toolbar" @pointerdown.stop>
      <div class="tp__modes" :data-mode="viewMode" role="group" aria-label="Transcript view">
        <span class="tp__mode-pill" aria-hidden="true" />
        <button
          :class="{ on: viewMode === 'clean' }"
          :aria-pressed="viewMode === 'clean'"
          @click="emit('update:viewMode', 'clean')"
        >
          Clean
        </button>
        <button
          :class="{ on: viewMode === 'raw' }"
          :aria-pressed="viewMode === 'raw'"
          @click="emit('update:viewMode', 'raw')"
        >
          Raw
        </button>
      </div>
      <button v-if="!followMode" class="tp__follow" @click="resumeFollow">Follow playback</button>
      <select
        v-if="tracks.length > 1"
        class="tp__lang"
        :value="transcript?.language"
        title="Transcript language"
        aria-label="Transcript language"
        @change="onLanguage"
      >
        <option v-for="t in tracks" :key="`${t.languageCode}-${t.kind}`" :value="t.languageCode">
          {{ t.name ?? t.languageCode }}{{ t.kind === 'asr' ? ' (auto)' : '' }}
        </option>
      </select>
      <button class="tp__import" title="Paste a transcript from YouTube or a .vtt/.srt file" @click="emit('import')">
        Import
      </button>
    </div>

    <button
      v-if="selectionAction"
      class="tp__save-selection"
      :style="{ left: `${selectionAction.x}px`, top: `${selectionAction.y}px` }"
      @pointerdown.stop
      @click.stop="saveSelection"
    >
      Save selection
    </button>

    <div v-if="syncNotice" class="tp__sync" :class="`tp__sync--${syncNotice.kind}`" role="status">
      <span class="tp__sync-text">{{ syncNotice.text }}</span>
      <button v-if="syncNotice.action === 'retry'" class="tp__sync-btn" @click="retryFailed">
        Retry
      </button>
      <button v-else-if="syncNotice.action === 'sync'" class="tp__sync-btn" @click="syncLocal">
        Sync now
      </button>
      <a
        v-if="syncNotice.href"
        class="tp__sync-link"
        :href="syncNotice.href"
        target="_blank"
        rel="noreferrer"
      >
        Open in Notion
      </a>
    </div>

    <div v-if="transcript?.untimed && hasTranscript" class="tp__notice" role="status">
      This transcript has no timestamps. Captures will not seek the video.
    </div>

    <div v-if="aiTranscript && hasTranscript" class="tp__notice tp__notice--ai" role="status">
      AI-generated transcript — produced by Gemini from the video; not verbatim captions; timestamps approximate.
    </div>

    <div v-if="loading" class="tp__skeleton" role="status" aria-label="Loading transcript">
      <div v-for="n in 6" :key="n" class="tp__skeleton-row">
        <span class="tp__skeleton-time" />
        <span class="tp__skeleton-text" :style="{ width: `${58 + (n % 3) * 13}%` }" />
      </div>
    </div>

    <div v-else-if="aiLoading" class="tp__skeleton" role="status" aria-label="Generating transcript with Gemini">
      <p class="tp__ai-generating">
        Generating a timestamped transcript with Gemini…
        <span>This runs on the local server and can take a minute for longer videos.</span>
      </p>
      <div v-for="n in 6" :key="n" class="tp__skeleton-row">
        <span class="tp__skeleton-time" />
        <span class="tp__skeleton-text" :style="{ width: `${58 + (n % 3) * 13}%` }" />
      </div>
    </div>

    <div v-else-if="!hasTranscript" class="tp__state tp__state--error" role="alert">
      <span class="tp__state-icon" aria-hidden="true">!</span>
      <strong>{{ unavailable.title }}</strong>
      <p>{{ unavailable.lead }}</p>
      <div v-if="geminiProblem" class="tp__keynote">
        <p>
          {{ geminiProblem }}
          <template v-if="aiStatus?.text.configured">
            Your {{ aiStatus.text.provider }} key works for Store moment, Summary and Reflect, but it can’t watch videos, so it can’t make a transcript.
          </template>
        </p>
        <button class="tp__primary" @click="openAiSettings">Add Gemini key</button>
      </div>
      <ol v-if="unavailable.steps" class="tp__steps">
        <li>Open the video on YouTube (button below).</li>
        <li>Expand the description, or click “⋯” under the player.</li>
        <li>Click “Show transcript”.</li>
        <li>In the transcript panel, click “⋮” → “Copy transcript”, or select the text and copy it.</li>
        <li>Come back here and paste it, or import a .srt / .vtt file.</li>
      </ol>
      <div class="tp__actions">
        <button :class="{ tp__primary: !geminiProblem }" @click="emit('retry')">Retry automatic transcript</button>
      </div>
      <div class="tp__actions">
        <button @click="emit('paste')">Paste transcript</button>
        <button @click="emit('import-file')">Import SRT/VTT</button>
        <a class="tp__open" :href="videoUrl" target="_blank" rel="noreferrer">Open on YouTube</a>
      </div>
      <p class="tp__hint">
        Store moment still works — it saves the current timestamp without a transcript.
      </p>
    </div>

    <div v-else-if="viewMode === 'clean'" ref="listEl" class="tp__list" data-scrollable role="list" @scroll="onListScroll">
      <div
        v-for="(p, i) in cleanParagraphs"
        :key="p.id"
        class="tp__para"
        :class="{ captured: paragraphCaptured(p), active: paragraphActive(p), playing: p.id === activeParagraphId }"
        :data-clean-index="i"
        :data-segment-ids="p.segmentIds.join(',')"
        :style="{ animationDelay: delay(i) }"
        role="listitem"
        @click="emit('seek', p.startTime)"
        @pointermove="onHover(p.segmentIds)"
      >
        <button
          type="button"
          class="tp__time"
          :title="`Seek to ${formatTime(p.startTime)}`"
          :aria-label="`Seek to ${formatTime(p.startTime)}`"
          @click.stop="emit('seek', p.startTime)"
        >
          {{ formatTime(p.startTime) }}
        </button>
        <span class="tp__text">{{ p.text }}</span>
        <button
          v-if="notesEnabled && hoveredCaptureId && hoveredFirstSegmentId && p.segmentIds.includes(hoveredFirstSegmentId)"
          type="button"
          class="tp__delete"
          title="Delete capture"
          aria-label="Delete capture"
          @pointerdown.stop
          @click.stop="emit('delete-capture', hoveredCaptureId)"
        >
          ×
        </button>
      </div>
    </div>

    <div v-else ref="listEl" class="tp__list" data-scrollable role="list" @scroll="onListScroll">
      <div
        v-for="(s, i) in segments"
        :key="s.id"
        class="tp__seg"
        :class="{ captured: segmentCaptured(s), active: segmentActive(s), playing: i === activeRawIndex }"
        :data-segment-index="i"
        :data-segment-ids="s.id"
        :style="{ animationDelay: delay(i) }"
        role="listitem"
        @click="emit('seek', s.start)"
        @pointermove="onHover([s.id])"
      >
        <button
          type="button"
          class="tp__time"
          :title="`Seek to ${formatTime(s.start)}`"
          :aria-label="`Seek to ${formatTime(s.start)}`"
          @click.stop="emit('seek', s.start)"
        >
          {{ formatTime(s.start) }}
        </button>
        <span class="tp__text">{{ s.text }}</span>
        <button
          v-if="notesEnabled && hoveredCaptureId && s.id === hoveredFirstSegmentId"
          type="button"
          class="tp__delete"
          title="Delete capture"
          aria-label="Delete capture"
          @pointerdown.stop
          @click.stop="emit('delete-capture', hoveredCaptureId)"
        >
          ×
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tp {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  height: 100%;
  background: var(--surface);
}
.tp__toolbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2);
  border-bottom: 1px solid var(--border);
}
.tp__modes {
  position: relative;
  display: flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  background: var(--surface-2);
}
.tp__mode-pill {
  position: absolute;
  top: 2px;
  bottom: 2px;
  left: 2px;
  width: calc((100% - 6px) / 2);
  border-radius: 6px;
  background: var(--surface);
  box-shadow: var(--shadow-sm);
  transition: transform var(--duration-base) var(--ease-out);
}
.tp__modes[data-mode='raw'] .tp__mode-pill {
  transform: translateX(calc(100% + 2px));
}
.tp__modes button {
  position: relative;
  z-index: 1;
  flex: 1;
  height: 22px;
  padding: 0 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.tp__modes button.on {
  color: var(--text);
}
.tp__lang {
  min-width: 0;
  height: 28px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  background: var(--surface);
  color: var(--text-2);
  font: inherit;
  font-size: 11.5px;
}
.tp__import {
  margin-left: auto;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.tp__import:hover {
  background: var(--hover);
  color: var(--text);
}
.tp__follow {
  flex: none;
  height: 28px;
  padding: 0 9px;
  border: 1px solid var(--accent);
  border-radius: var(--radius-full);
  background: var(--accent-soft);
  color: var(--accent);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.tp__follow:hover {
  background: var(--accent);
  color: var(--accent-text);
}
.tp__save-selection {
  position: absolute;
  z-index: 4;
  transform: translate(-50%, -100%);
  padding: 5px 10px;
  border: 1px solid var(--accent);
  border-radius: var(--radius-full);
  background: var(--accent);
  color: var(--accent-text);
  font: inherit;
  font-size: 11.5px;
  box-shadow: var(--shadow-md);
  cursor: pointer;
}
/* Keep the positioning transform while pressed (the global button:active
   rule would replace it and the button would jump away mid-click). */
.tp__save-selection:active {
  transform: translate(-50%, -100%) scale(0.96);
}
.tp__skeleton {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  padding: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.tp__notice {
  flex: none;
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--border);
  background: var(--warn-soft);
  color: var(--warn);
  font-size: var(--text-caption);
  line-height: 1.45;
}
/* AI transcripts are labelled so they are never mistaken for verbatim captions. */
.tp__notice--ai {
  background: var(--accent-soft);
  color: var(--accent);
}
.tp__ai-generating {
  margin: 0;
  color: var(--text-2);
  font-size: 12.5px;
  line-height: 1.55;
  text-align: center;
}
.tp__ai-generating span {
  display: block;
  margin-top: 2px;
  color: var(--text-3);
  font-size: 11.5px;
}
.tp__sync {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--border);
  font-size: var(--text-caption);
  line-height: 1.45;
}
.tp__sync-text {
  flex: 1;
  min-width: 0;
}
.tp__sync--error {
  background: var(--danger-soft);
  color: var(--danger);
}
.tp__sync--pending {
  background: var(--hover);
  color: var(--text-2);
}
.tp__sync--local {
  background: var(--warn-soft);
  color: var(--warn);
}
.tp__sync--synced {
  background: var(--hover);
  color: var(--text-3);
}
.tp__sync-btn,
.tp__sync-link {
  flex: none;
  padding: 2px 8px;
  border: 1px solid currentColor;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 11px;
  text-decoration: none;
  cursor: pointer;
}
.tp__sync-btn:hover,
.tp__sync-link:hover {
  background: var(--surface);
}
.tp__skeleton-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.tp__skeleton-time,
.tp__skeleton-text {
  height: 11px;
  border-radius: var(--radius-micro);
  background: linear-gradient(90deg, var(--border) 25%, var(--border-strong) 50%, var(--border) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.5s infinite;
}
.tp__skeleton-time {
  flex: none;
  width: 44px;
}
.tp__skeleton-text {
  flex: none;
}
@keyframes shimmer {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -200% 0;
  }
}
.tp__state {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-6) var(--space-4);
  color: var(--text-2);
  font-size: 12.5px;
  line-height: 1.55;
  text-align: center;
}
.tp__state-icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  margin: 0 auto var(--space-2);
  border-radius: 50%;
  background: var(--danger-soft);
  color: var(--danger);
  font-weight: 650;
}
.tp__state strong {
  display: block;
  margin-bottom: 6px;
  color: var(--text);
  font-size: var(--text-small);
}
.tp__state p {
  margin: 0 auto;
  max-width: 460px;
}
.tp__actions {
  display: flex;
  justify-content: center;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
.tp__actions + .tp__actions {
  margin-top: var(--space-2);
}
.tp__actions .tp__primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-text);
}
.tp__actions .tp__primary:hover {
  background: var(--accent-strong);
}
.tp__steps {
  max-width: 380px;
  margin: var(--space-3) auto 0;
  padding: 0 0 0 var(--space-4);
  color: var(--text-2);
  font-size: 12.5px;
  line-height: 1.6;
  text-align: left;
}
.tp__steps li + li {
  margin-top: 2px;
}
.tp__actions button,
.tp__actions .tp__open {
  height: 30px;
  padding: 0 var(--space-3);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-medium);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  line-height: 28px;
  text-decoration: none;
  cursor: pointer;
}
.tp__actions button:hover,
.tp__actions .tp__open:hover {
  background: var(--hover);
}
.tp__hint {
  margin-top: var(--space-3) !important;
  color: var(--text-3);
  font-size: 11.5px;
}
.tp__list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-2) var(--space-2) var(--space-4);
}
.tp__para,
.tp__seg {
  position: relative;
  display: flex;
  gap: var(--space-2);
  padding: 6px var(--space-2);
  border-left: 2px solid transparent;
  border-radius: var(--radius-medium);
  cursor: pointer;
  line-height: 1.55;
  animation: tp-in var(--duration-base) var(--ease-out) both;
}
.tp__para {
  margin-bottom: 2px;
}
.tp__para:hover,
.tp__seg:hover {
  background: var(--hover);
}
.tp__para.captured,
.tp__seg.captured {
  background: var(--capture-hl);
  border-left-color: var(--accent);
}
.tp__para.active,
.tp__seg.active {
  background: var(--capture-flash);
  border-left-color: var(--accent);
}
.tp__para.playing,
.tp__seg.playing {
  box-shadow: inset 3px 0 0 var(--accent);
}
.tp__time {
  position: relative;
  flex: none;
  width: 44px;
  padding: 2px 0;
  border: 0;
  border-radius: var(--radius-micro);
  background: transparent;
  color: var(--text-3);
  font: inherit;
  font-size: var(--text-caption);
  font-variant-numeric: tabular-nums;
  text-align: left;
  cursor: pointer;
}
.tp__time::after {
  content: '';
  position: absolute;
  inset: -6px -4px;
}
.tp__time:hover {
  color: var(--accent);
}
.tp__text {
  flex: 1;
  min-width: 0;
  color: var(--text);
  font-size: var(--text-small);
  text-wrap: pretty;
}
.tp__delete {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: var(--danger);
  color: #fff;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  box-shadow: var(--shadow-sm);
}
.tp__delete::after {
  content: '';
  position: absolute;
  inset: -6px;
}
.tp__delete:focus-visible {
  box-shadow: var(--focus-ring);
}
.tp__delete:hover {
  filter: brightness(1.1);
}
@keyframes tp-in {
  from {
    opacity: 0;
    transform: translateY(3px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
.tp__keynote {
  max-width: 460px;
  margin: 4px auto 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-left: 3px solid var(--warn);
  border-radius: 8px;
  background: var(--surface-2);
  text-align: left;
}
.tp__keynote p {
  margin: 0 0 8px;
}
.tp__keynote button {
  height: 30px;
  padding: 0 var(--space-3);
  border: 1px solid var(--accent);
  border-radius: var(--radius-medium);
  background: var(--accent);
  color: var(--accent-text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.tp__keynote button:hover {
  background: var(--accent-strong);
}
</style>
