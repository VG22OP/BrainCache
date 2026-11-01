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
const importText = ref('')
const importError = ref<string | null>(null)
const importing = ref(false)

function openImport() {
  importOpen.value = true
  importText.value = ''
  importError.value = null
}

async function doImport() {
  importing.value = true
  importError.value = null
  try {
    const t = await saveManualTranscript(videoId.value, importText.value, language.value)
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
  <div class="yt" :class="{ 'yt--full': fullscreen, 'yt--notes': notes.enabled }">
    <div class="yt__main">
      <div class="yt__player">
        <div :key="playerKey" ref="playerHost" class="yt__player-host" />
        <div v-if="playerError" class="yt__player-error">{{ playerError }}</div>
      </div>

      <div class="yt__bar">
        <div class="yt__titles">
          <strong :title="title">{{ title }}</strong>
          <span v-if="channel">{{ channel }}</span>
        </div>
        <span class="yt__clock">{{ formatTime(currentTime) }} / {{ formatTime(duration || sourceDuration) }}</span>
        <a
          class="yt__open"
          :href="youtubeWatchUrl(videoId, currentTime)"
          target="_blank"
          rel="noreferrer"
          title="Open on YouTube"
        >↗</a>
        <button v-if="!fullscreen" class="yt__btn" :class="{ on: transcriptOpen }" @click="toggleTranscript">
          Transcript
        </button>
        <button v-if="fullscreen" class="yt__btn" @click="openSummary">Summarize</button>
        <button class="yt__btn" :class="{ on: notes.enabled }" @click="notes.setEnabled(!notes.enabled)">
          Notes Mode
        </button>
      </div>
    </div>

    <aside v-if="fullscreen" class="yt__right">
      <div class="yt__tabs">
        <button :class="{ on: tab === 'transcript' }" @click="tab = 'transcript'">Transcript</button>
        <button :class="{ on: tab === 'keypoints' }" @click="tab = 'keypoints'">Key Points</button>
      </div>
      <YouTubeTranscriptPanel
        v-if="tab === 'transcript'"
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
    </aside>

    <div v-else-if="transcriptOpen" class="yt__panel">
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

    <div v-if="importOpen" class="yt__import" @pointerdown.stop>
      <div class="yt__import-card">
        <strong>Import transcript</strong>
        <p>Paste a VTT/SRT transcript, or lines like “0:00 text”.</p>
        <textarea v-model="importText" data-scrollable placeholder="0:00 Welcome to the video…" />
        <p v-if="importError" class="yt__import-error">{{ importError }}</p>
        <div class="yt__import-actions">
          <button @click="importOpen = false">Cancel</button>
          <button class="primary" :disabled="importing" @click="doImport">
            {{ importing ? 'Importing…' : 'Import' }}
          </button>
        </div>
      </div>
    </div>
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
  gap: 8px;
  padding: 7px 10px;
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  font-size: 12px;
}
.yt__titles {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.yt__titles strong,
.yt__titles span {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.yt__titles strong {
  font-size: 13px;
}
.yt__titles span {
  color: var(--text-3);
}
.yt__clock {
  flex: none;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.yt__open {
  flex: none;
  color: var(--text-3);
  text-decoration: none;
  font-size: 13px;
}
.yt__open:hover {
  color: var(--text);
}
.yt__btn {
  flex: none;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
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
.yt__panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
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
  flex: none;
  display: flex;
  gap: 2px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
}
.yt__tabs button {
  height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.yt__tabs button.on {
  background: var(--accent-soft);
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
.yt__import {
  position: absolute;
  inset: 0;
  z-index: 6;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgb(0 0 0 / 0.45);
}
.yt__import-card {
  width: min(520px, 100%);
  max-height: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  box-shadow: var(--shadow-lg);
  font-size: 12.5px;
}
.yt__import-card p {
  margin: 0;
  color: var(--text-2);
}
.yt__import-card textarea {
  min-height: 160px;
  max-height: 40vh;
  resize: vertical;
  padding: 8px;
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  line-height: 1.45;
}
.yt__import-error {
  color: var(--danger) !important;
}
.yt__import-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.yt__import-actions button {
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.yt__import-actions button.primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-text);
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
