<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import {
  newId,
  type Capture,
  type Locator,
  type YouTubeLocator,
  type YouTubeObject,
  type YouTubeSummary,
  type YouTubeSummaryKeyPoint,
  type YouTubeTranscript,
} from '../../knowledge/models'
import { useWorkspace } from '../../stores/workspace'
import { useNotesMode } from '../../capture/notesMode'
import { saveCapture } from '../../capture/captureEngine'
import type { CaptureAdapter } from '../../capture/types'
import { loadTranscript, saveManualTranscript } from './transcript'
import { cleanTranscript } from './cleanTranscript'
import { resolveSelection, type YtPosition } from './selection'
import { deleteSummary, generateSummary, getCachedSummary, isSummaryStale } from './summary'
import { loadYouTubeApi, type YTNamespace, type YTPlayer } from './player'
import { formatTime, youtubeWatchUrl } from './url'
import YouTubeTranscriptPanel from './YouTubeTranscriptPanel.vue'
import YouTubeSummaryPanel from './YouTubeSummaryPanel.vue'
import YouTubeImportDialog from './YouTubeImportDialog.vue'

const props = defineProps<{ object: YouTubeObject; suspended: boolean; fullscreen?: boolean }>()

const ws = useWorkspace()
const notes = useNotesMode()

const sourceId = computed(() => props.object.data.sourceId)
const source = computed(() => ws.sources.get(sourceId.value))
const videoId = computed(() => (source.value?.type === 'youtube' ? source.value.videoId : ''))
const title = computed(() => source.value?.name ?? 'YouTube')
const channel = computed(() => (source.value?.type === 'youtube' ? source.value.channelName : undefined))
const sourceDuration = computed(() => (source.value?.type === 'youtube' ? (source.value.duration ?? 0) : 0))

// ---------- Player ----------
const playerHost = ref<HTMLElement | null>(null)
const playerKey = ref(0)
const player = shallowRef<YTPlayer | null>(null)
const ready = ref(false)
const playerError = ref<string | null>(null)
const duration = ref(0)
const currentTime = ref(0)
const playing = ref(false)
let yt: YTNamespace | null = null
let ticker: number | undefined
let pendingSeek: number | null = null

function startTicker() {
  stopTicker()
  ticker = window.setInterval(() => {
    if (player.value) currentTime.value = player.value.getCurrentTime()
  }, 500)
}

function stopTicker() {
  if (ticker) {
    clearInterval(ticker)
    ticker = undefined
  }
}

function seek(t: number) {
  if (player.value && ready.value) player.value.seekTo(t, true)
  else pendingSeek = t
}

function applyPendingSeek() {
  if (pendingSeek != null && player.value && ready.value) {
    player.value.seekTo(pendingSeek, true)
    pendingSeek = null
  }
}

function playerErrorMessage(code: number) {
  switch (code) {
    case 2:
      return 'The video ID is invalid.'
    case 5:
      return 'The video could not be played in this browser.'
    case 100:
      return 'This video is unavailable.'
    case 101:
    case 150:
      return 'The owner does not allow this video to be embedded.'
    default:
      return 'The video could not be played.'
  }
}

async function createPlayer() {
  if (!playerHost.value || !videoId.value) return
  playerError.value = null
  try {
    yt = await loadYouTubeApi()
    if (!playerHost.value) return
    player.value = new yt.Player(playerHost.value, {
      videoId: videoId.value,
      playerVars: { rel: 0, modestbranding: 1, playsinline: 1 },
      events: {
        onReady: (e) => {
          ready.value = true
          duration.value = e.target.getDuration()
          applyPendingSeek()
        },
        onStateChange: (e) => {
          playing.value = e.data === yt!.PlayerState.PLAYING
          if (playing.value) startTicker()
          else {
            stopTicker()
            if (player.value) currentTime.value = player.value.getCurrentTime()
          }
        },
        onError: (e) => {
          playerError.value = playerErrorMessage(e.data)
        },
      },
    })
  } catch (e) {
    playerError.value = e instanceof Error ? e.message : 'Could not load the YouTube player.'
  }
}

function destroyPlayer() {
  stopTicker()
  player.value?.destroy()
  player.value = null
  ready.value = false
}

// ---------- Transcript ----------
const transcript = shallowRef<YouTubeTranscript | null>(null)
const transcriptLoading = ref(false)
const transcriptError = ref<string | null>(null)
const transcriptOpen = ref(!!props.fullscreen)
const viewMode = ref<'clean' | 'raw'>('clean')
const language = ref<string | undefined>(undefined)

const cleanParagraphs = computed(() =>
  transcript.value?.status === 'ok' ? cleanTranscript(transcript.value.segments) : [],
)

const captures = computed(() =>
  [...ws.captures.values()].filter((c) => c.sourceId === sourceId.value && c.locator.kind === 'youtube'),
)

function segmentIdsOf(c: Capture): string[] {
  if (c.locator.kind !== 'youtube') return []
  if (c.locator.segmentIds?.length) return c.locator.segmentIds
  const segs = transcript.value?.segments ?? []
  const start = c.locator.startSegment
  if (start == null) return []
  const end = c.locator.endSegment ?? start
  return segs.slice(start, end + 1).map((s) => s.id)
}

const capturedSegmentIds = computed(() => {
  const set = new Set<string>()
  for (const c of captures.value) for (const id of segmentIdsOf(c)) set.add(id)
  return set
})

const captureBySegment = computed(() => {
  const map = new Map<string, Capture>()
  for (const c of captures.value) for (const id of segmentIdsOf(c)) map.set(id, c)
  return map
})

const activeLocator = computed<YouTubeLocator | null>(() => {
  const f = notes.flash
  if (f && f.objectId === props.object.id && f.locator.kind === 'youtube') return f.locator
  const r = notes.reveal
  if (r && r.sourceId === sourceId.value && r.locator.kind === 'youtube') return r.locator
  return null
})

const activeSegmentIds = computed(() => {
  const l = activeLocator.value
  if (!l) return new Set<string>()
  if (l.segmentIds?.length) return new Set(l.segmentIds)
  const segs = transcript.value?.segments ?? []
  const start = l.startSegment
  if (start == null) return new Set<string>()
  const end = l.endSegment ?? start
  return new Set(segs.slice(start, end + 1).map((s) => s.id))
})

const transcriptStatus = computed(() => {
  if (transcriptLoading.value) return { cls: 'loading', label: 'Loading transcript' }
  if (transcript.value?.status === 'ok') {
    return { cls: 'ok', label: `${transcript.value.segments.length} transcript segments` }
  }
  if (transcriptError.value) return { cls: 'error', label: 'Transcript unavailable' }
  return { cls: 'idle', label: 'Transcript not loaded' }
})

async function loadTranscriptData(refresh = false) {
  if (!videoId.value) return
  transcriptLoading.value = true
  transcriptError.value = null
  try {
    const t = await loadTranscript(videoId.value, { language: language.value, refresh })
    transcript.value = t
    if (t.title || t.channelName || t.duration || t.thumbnailUrl) {
      ws.updateYouTubeMeta(sourceId.value, {
        title: t.title,
        channelName: t.channelName,
        duration: t.duration,
        thumbnailUrl: t.thumbnailUrl,
      })
    }
    if (t.status !== 'ok') {
      transcriptError.value = t.error ?? 'Transcript unavailable.'
    } else {
      const cached = await getCachedSummary(videoId.value)
      if (cached) {
        summary.value = cached
        summaryStale.value = isSummaryStale(cached, t.hash)
      }
      applyReveal(notes.reveal)
    }
  } catch (e) {
    transcriptError.value = e instanceof Error ? e.message : 'Could not load the transcript.'
  } finally {
    transcriptLoading.value = false
  }
}

async function onLanguage(code: string) {
  language.value = code
  await loadTranscriptData(true)
}

// ---------- Import ----------
const importOpen = ref(false)
const importError = ref<string | null>(null)
const importing = ref(false)

function openImport() {
  importOpen.value = true
  importError.value = null
}

async function onImport(text: string) {
  importing.value = true
  importError.value = null
  try {
    const t = await saveManualTranscript(videoId.value, text, language.value)
    transcript.value = t
    transcriptError.value = null
    importOpen.value = false
    applyReveal(notes.reveal)
  } catch (e) {
    importError.value = e instanceof Error ? e.message : 'Could not import the transcript.'
  } finally {
    importing.value = false
  }
}

// ---------- Summary ----------
const tab = ref<'transcript' | 'keypoints'>('transcript')
const summary = shallowRef<YouTubeSummary | null>(null)
const summaryLoading = ref(false)
const summaryError = ref<string | null>(null)
const summaryStale = ref(false)

async function runSummary() {
  if (summaryLoading.value) return
  const t = transcript.value
  if (!t || t.status !== 'ok') return
  summaryLoading.value = true
  summaryError.value = null
  try {
    const s = await generateSummary({ videoId: videoId.value, title: title.value, segments: t.segments })
    summary.value = s
    summaryStale.value = false
  } catch (e) {
    summaryError.value = e instanceof Error ? e.message : 'Could not generate a summary.'
  } finally {
    summaryLoading.value = false
  }
}

/** Open the Key Points tab, generating only when there is no fresh summary. */
function openSummary() {
  tab.value = 'keypoints'
  if (!summary.value || summaryStale.value) void runSummary()
}

async function clearSummary() {
  await deleteSummary(videoId.value)
  summary.value = null
  summaryError.value = null
  summaryStale.value = false
}

function baseCapture(text: string, locator: YouTubeLocator, originalText?: string): Capture | null {
  if (!ws.canvas) return null
  return {
    id: newId(),
    type: 'capture',
    text,
    ...(originalText ? { originalText } : {}),
    captureKind: 'ai_key_point',
    sourceId: sourceId.value,
    sourceType: 'youtube',
    sourceName: title.value,
    locator,
    canvasId: ws.canvas.id,
    ...(source.value?.knowledgePageId ? { knowledgePageId: source.value.knowledgePageId } : {}),
    createdAt: Date.now(),
  }
}

async function saveKeyPoint(kp: YouTubeSummaryKeyPoint) {
  const segs = transcript.value?.segments ?? []
  const cited = segs.filter((s) => kp.segmentIds.includes(s.id))
  const originalText = cited.map((s) => s.text).join(' ').trim()
  const capture = baseCapture(
    kp.text,
    {
      kind: 'youtube',
      videoId: videoId.value,
      startTime: kp.startTime,
      ...(kp.endTime != null ? { endTime: kp.endTime } : {}),
      segmentIds: kp.segmentIds,
      ...(cited.length ? { startSegment: segs.indexOf(cited[0]), endSegment: segs.indexOf(cited[cited.length - 1]) } : {}),
    },
    originalText || undefined,
  )
  if (capture) await saveCapture(capture, { noteCard: true, anchorObjectId: props.object.id })
}

async function saveOutline() {
  const s = summary.value
  if (!s) return
  const lines = [
    s.overview,
    ...s.topics.flatMap((t) => [t.title, ...t.keyPoints.map((k) => `• ${formatTime(k.startTime)} — ${k.text}`)]),
  ].filter(Boolean)
  const ids = [...new Set(s.topics.flatMap((t) => t.keyPoints.flatMap((k) => k.segmentIds)))]
  const segs = transcript.value?.segments ?? []
  const cited = segs.filter((x) => ids.includes(x.id))
  const startTime = cited.length ? Math.min(...cited.map((x) => x.start)) : 0
  const endTime = cited.length ? Math.max(...cited.map((x) => x.start + (x.duration || 0))) : undefined
  const capture = baseCapture(lines.join('\n'), {
    kind: 'youtube',
    videoId: videoId.value,
    startTime,
    ...(endTime != null ? { endTime } : {}),
    segmentIds: ids,
  })
  if (capture) await saveCapture(capture, { noteCard: true, anchorObjectId: props.object.id })
}

// ---------- Notes Mode ----------
function caretOffset(textEl: HTMLElement, x: number, y: number): number {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
  }
  let node: Node | null = null
  let offset = 0
  if (doc.caretRangeFromPoint) {
    const range = doc.caretRangeFromPoint(x, y)
    if (range) {
      node = range.startContainer
      offset = range.startOffset
    }
  } else if (doc.caretPositionFromPoint) {
    const pos = doc.caretPositionFromPoint(x, y)
    if (pos) {
      node = pos.offsetNode
      offset = pos.offset
    }
  }
  if (!node || !textEl.contains(node)) return 0
  return offset
}

function hitTest(x: number, y: number): YtPosition | null {
  const el = document.elementFromPoint(x, y) as HTMLElement | null
  if (!el) return null
  if (viewMode.value === 'clean') {
    const p = el.closest<HTMLElement>('[data-clean-index]')
    if (!p) return null
    const textEl = p.querySelector<HTMLElement>('.tp__text') ?? p
    return { kind: 'clean', paragraph: Number(p.dataset.cleanIndex), offset: caretOffset(textEl, x, y) }
  }
  const s = el.closest<HTMLElement>('[data-segment-index]')
  if (!s) return null
  const textEl = s.querySelector<HTMLElement>('.tp__text') ?? s
  return { kind: 'raw', segment: Number(s.dataset.segmentIndex), offset: caretOffset(textEl, x, y) }
}

function buildLocator(ids: string[], startTime: number, endTime: number): YouTubeLocator {
  const segs = transcript.value?.segments ?? []
  const first = ids.length ? segs.findIndex((s) => s.id === ids[0]) : -1
  const last = ids.length ? segs.findIndex((s) => s.id === ids[ids.length - 1]) : -1
  return {
    kind: 'youtube',
    videoId: videoId.value,
    startTime,
    endTime,
    segmentIds: ids,
    ...(first >= 0 ? { startSegment: first } : {}),
    ...(last >= 0 ? { endSegment: last } : {}),
  }
}

const adapter: CaptureAdapter<YtPosition> = {
  objectId: props.object.id,
  source: () => source.value,
  noteCard: true,
  hitTest,
  async resolve(a, b) {
    const segs = transcript.value?.segments ?? []
    if (!segs.length) return null
    const sel = resolveSelection(cleanParagraphs.value, segs, a, b)
    if (!sel) return null
    return {
      text: sel.text,
      originalText: sel.originalText,
      captureKind: 'transcript_excerpt',
      locator: buildLocator(sel.segmentIds, sel.startTime, sel.endTime),
    }
  },
}

function onPoint(e: PointerEvent) {
  void notes.handlePoint(adapter, e.clientX, e.clientY, e.shiftKey)
}

// ---------- Layout ----------
const COMPACT_H = 480
const EXPANDED_H = 760

function setTranscriptOpen(open: boolean) {
  transcriptOpen.value = open
  if (props.fullscreen) return
  const expanded = transcript.value?.status === 'ok' ? EXPANDED_H : 560
  const target = open ? Math.max(props.object.h, expanded) : COMPACT_H
  if (props.object.h !== target) ws.updateObject(props.object.id, { h: target })
}

function toggleTranscript() {
  setTranscriptOpen(!transcriptOpen.value)
}

function applyReveal(r: { sourceId: string; locator: Locator } | null) {
  if (!r || r.sourceId !== sourceId.value || r.locator.kind !== 'youtube') return
  seek(r.locator.startTime)
  if (props.fullscreen) tab.value = 'transcript'
  else setTranscriptOpen(true)
}

// ---------- Lifecycle ----------
watch(() => notes.reveal, (r) => applyReveal(r))
watch(
  () => notes.flash,
  (f) => {
    if (f && f.objectId === props.object.id && f.locator.kind === 'youtube') {
      if (props.fullscreen) tab.value = 'transcript'
      else setTranscriptOpen(true)
    }
  },
)
watch(videoId, async () => {
  destroyPlayer()
  playerKey.value++
  transcript.value = null
  summary.value = null
  summaryStale.value = false
  summaryError.value = null
  await nextTick()
  void createPlayer()
  void loadTranscriptData()
})
watch(transcript, () => applyReveal(notes.reveal))

onMounted(() => {
  void createPlayer()
  void loadTranscriptData()
})
onBeforeUnmount(() => {
  destroyPlayer()
})
</script>

<template>
  <div class="yt" :class="{ 'yt--full': fullscreen, 'yt--notes': notes.enabled, 'yt--transcript': !fullscreen && transcriptOpen }">
    <div class="yt__main">
      <div class="yt__player">
        <div :key="playerKey" ref="playerHost" class="yt__player-host" />
        <div v-if="playerError" class="yt__player-error">{{ playerError }}</div>
      </div>

      <div class="yt__bar">
        <span
          class="yt__status"
          :class="`yt__status--${transcriptStatus.cls}`"
          :title="transcriptStatus.label"
          :aria-label="transcriptStatus.label"
          role="img"
        />
        <div v-if="!fullscreen" class="yt__titles">
          <strong :title="title">{{ title }}</strong>
          <span v-if="channel">{{ channel }}</span>
        </div>
        <div v-else class="yt__spacer" />
        <span class="yt__clock">{{ formatTime(currentTime) }} / {{ formatTime(duration || sourceDuration) }}</span>
        <a
          class="yt__open"
          :href="youtubeWatchUrl(videoId, currentTime)"
          target="_blank"
          rel="noreferrer"
          title="Open on YouTube"
          aria-label="Open on YouTube"
        >
          <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
            <path d="M4 2h6v6M10 2 2 10" />
          </svg>
        </a>
        <button
          v-if="!fullscreen"
          class="yt__btn"
          :class="{ on: transcriptOpen }"
          :aria-pressed="transcriptOpen"
          @click="toggleTranscript"
        >
          Transcript
          <svg class="yt__chevron" :class="{ open: transcriptOpen }" viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
            <path d="m3 4.5 3 3 3-3" />
          </svg>
        </button>
        <button v-if="fullscreen" class="yt__btn yt__btn--primary" @click="openSummary">
          <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
            <path d="M6 1.5 7.2 4.8 10.5 6 7.2 7.2 6 10.5 4.8 7.2 1.5 6 4.8 4.8Z" />
          </svg>
          Summarize
        </button>
        <button
          class="yt__btn"
          :class="{ on: notes.enabled }"
          :aria-pressed="notes.enabled"
          @click="notes.setEnabled(!notes.enabled)"
        >
          Notes Mode
        </button>
      </div>
    </div>

    <aside v-if="fullscreen" class="yt__right">
      <div class="yt__tabs" role="tablist" aria-label="Video research">
        <span class="yt__tab-pill" :class="{ right: tab === 'keypoints' }" aria-hidden="true" />
        <button
          id="yt-tab-transcript"
          role="tab"
          aria-controls="yt-panel-transcript"
          :aria-selected="tab === 'transcript'"
          :class="{ on: tab === 'transcript' }"
          @click="tab = 'transcript'"
        >
          Transcript
        </button>
        <button
          id="yt-tab-keypoints"
          role="tab"
          aria-controls="yt-panel-keypoints"
          :aria-selected="tab === 'keypoints'"
          :class="{ on: tab === 'keypoints' }"
          @click="tab = 'keypoints'"
        >
          Key Points
        </button>
      </div>
      <Transition name="yt-tab" mode="out-in">
        <YouTubeTranscriptPanel
          v-if="tab === 'transcript'"
          id="yt-panel-transcript"
          key="transcript"
          role="tabpanel"
          aria-label="Transcript"
          :transcript="transcript"
          :loading="transcriptLoading"
          :error="transcriptError"
          :view-mode="viewMode"
          :clean-paragraphs="cleanParagraphs"
          :captured-segment-ids="capturedSegmentIds"
          :active-segment-ids="activeSegmentIds"
          :capture-by-segment="captureBySegment"
          :notes-enabled="notes.enabled"
          @update:view-mode="viewMode = $event"
          @language="onLanguage"
          @retry="loadTranscriptData(true)"
          @import="openImport"
          @seek="seek"
          @point="onPoint"
          @delete-capture="ws.deleteCapture($event)"
        />
        <YouTubeSummaryPanel
          v-else
          id="yt-panel-keypoints"
          key="keypoints"
          role="tabpanel"
          aria-label="Key points"
          :summary="summary"
          :loading="summaryLoading"
          :error="summaryError"
          :stale="summaryStale"
          :has-transcript="transcript?.status === 'ok'"
          @generate="runSummary"
          @seek="seek"
          @save-key-point="saveKeyPoint"
          @save-outline="saveOutline"
          @clear="clearSummary"
        />
      </Transition>
    </aside>

    <Transition name="yt-panel">
      <div v-if="!fullscreen && transcriptOpen" class="yt__panel">
        <YouTubeTranscriptPanel
          :transcript="transcript"
          :loading="transcriptLoading"
          :error="transcriptError"
          :view-mode="viewMode"
          :clean-paragraphs="cleanParagraphs"
          :captured-segment-ids="capturedSegmentIds"
          :active-segment-ids="activeSegmentIds"
          :capture-by-segment="captureBySegment"
          :notes-enabled="notes.enabled"
          @update:view-mode="viewMode = $event"
          @language="onLanguage"
          @retry="loadTranscriptData(true)"
          @import="openImport"
          @seek="seek"
          @point="onPoint"
          @delete-capture="ws.deleteCapture($event)"
        />
      </div>
    </Transition>

    <YouTubeImportDialog
      v-if="importOpen"
      :error="importError"
      :importing="importing"
      @close="importOpen = false"
      @import="onImport"
    />
  </div>
</template>

<style scoped>
.yt {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  background: var(--surface);
  min-height: 0;
}
.yt__main {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.yt__player {
  position: relative;
  flex: 1;
  min-height: 0;
  background: #000;
  overflow: hidden;
}
.yt__player-host,
.yt__player :deep(iframe) {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border: 0;
}
.yt__player-error {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgb(0 0 0 / 0.72);
  color: #fff;
  font-size: 13px;
  text-align: center;
}
.yt__bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  font-size: var(--text-caption);
}
.yt__status {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-3);
}
.yt__status--ok {
  background: var(--ok);
}
.yt__status--loading {
  background: var(--warn);
  animation: yt-pulse 1.2s ease-in-out infinite alternate;
}
.yt__status--error {
  background: var(--danger);
}
@keyframes yt-pulse {
  to {
    opacity: 0.35;
  }
}
.yt__titles {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.yt__spacer {
  flex: 1;
}
.yt__titles strong,
.yt__titles span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.yt__titles strong {
  font-size: var(--text-small);
  font-weight: 600;
}
.yt__titles span {
  color: var(--text-3);
  font-size: var(--text-caption);
}
.yt__clock {
  flex: none;
  color: var(--text-3);
  font-size: var(--text-caption);
  font-variant-numeric: tabular-nums;
}
.yt__open {
  flex: none;
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border-radius: var(--radius-medium);
  color: var(--text-3);
  text-decoration: none;
}
.yt__open:active {
  transform: scale(0.96);
}
.yt__open svg {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
}
.yt__open:hover {
  background: var(--hover);
  color: var(--text);
}
.yt__btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: var(--text-caption);
  cursor: pointer;
}
.yt__btn svg {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.3;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.yt__btn:hover {
  background: var(--hover);
  color: var(--text);
}
.yt__btn.on {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
}
.yt__btn--primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-text);
}
.yt__btn--primary:hover {
  background: var(--accent-strong);
  color: var(--accent-text);
}
.yt__chevron {
  transition: transform var(--duration-base) var(--ease-out);
}
.yt__chevron.open {
  transform: rotate(180deg);
}
.yt__panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
/* Normal window with the transcript open: keep the video at 16:9 and give the
   remaining height to the transcript instead of splitting the window in half. */
.yt--transcript .yt__main {
  flex: none;
}
.yt--transcript .yt__player {
  flex: none;
  aspect-ratio: 16 / 9;
}
.yt__right {
  flex: 1;
  min-width: 320px;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-left: 1px solid var(--border);
}
.yt__tabs {
  position: relative;
  flex: none;
  display: flex;
  gap: 2px;
  padding: 6px var(--space-2);
  border-bottom: 1px solid var(--border);
}
.yt__tab-pill {
  position: absolute;
  top: 6px;
  bottom: 6px;
  left: var(--space-2);
  width: calc((100% - 18px) / 2);
  border-radius: var(--radius-medium);
  background: var(--accent-soft);
  transition: transform var(--duration-base) var(--ease-out);
}
.yt__tab-pill.right {
  transform: translateX(calc(100% + 2px));
}
.yt__tabs button {
  position: relative;
  z-index: 1;
  flex: 1;
  height: 26px;
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-medium);
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: var(--text-caption);
  cursor: pointer;
}
.yt__tabs button.on {
  color: var(--accent);
}
.yt--full {
  flex-direction: row;
}
.yt--full .yt__main {
  flex: 1.6;
  min-width: 0;
}
.yt--full .yt__bar {
  border-bottom: 0;
}
.yt--full .yt__player {
  flex: 1;
}
.yt.is-notes-mode .yt__panel,
.yt.is-notes-mode .yt__right {
  cursor: text;
}
.yt-panel-enter-active,
.yt-panel-leave-active {
  transition:
    opacity var(--duration-base) var(--ease-out),
    transform var(--duration-base) var(--ease-out);
}
.yt-panel-enter-from,
.yt-panel-leave-to {
  opacity: 0;
  transform: translateY(4px);
}
.yt-tab-enter-active,
.yt-tab-leave-active {
  transition:
    opacity var(--duration-fast) var(--ease-out),
    transform var(--duration-fast) var(--ease-out);
}
.yt-tab-enter-from,
.yt-tab-leave-to {
  opacity: 0;
  transform: translateY(3px);
}
@media (max-width: 900px) {
  .yt--full {
    flex-direction: column;
  }
  .yt--full .yt__main {
    flex: 1;
  }
  .yt__right {
    flex: 1;
    min-width: 0;
    border-left: 0;
    border-top: 1px solid var(--border);
  }
}
</style>
