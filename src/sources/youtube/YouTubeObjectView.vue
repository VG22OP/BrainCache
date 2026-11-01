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
import YouTubeReflectPanel from './YouTubeReflectPanel.vue'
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
const videoUrl = computed(() =>
  source.value?.type === 'youtube' ? source.value.url : youtubeWatchUrl(videoId.value),
)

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
    if (t.status !== 'ok') transcriptError.value = t.error ?? 'Transcript unavailable.'
    else applyReveal(notes.reveal)
    const cached = await getCachedSummary(videoId.value)
    if (cached) {
      summary.value = cached
      summaryStale.value = isSummaryStale(cached, t.hash)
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
    const cached = await getCachedSummary(videoId.value)
    if (cached) {
      summary.value = cached
      summaryStale.value = isSummaryStale(cached, t.hash)
    }
    applyReveal(notes.reveal)
  } catch (e) {
    importError.value = e instanceof Error ? e.message : 'Could not import the transcript.'
  } finally {
    importing.value = false
  }
}

// ---------- Research tabs ----------
type TabId = 'transcript' | 'keypoints' | 'summary' | 'reflect'
const tabs: Array<{ id: TabId; label: string }> = [
  { id: 'transcript', label: 'Transcript' },
  { id: 'keypoints', label: 'Key Points' },
  { id: 'summary', label: 'Summary' },
  { id: 'reflect', label: 'Reflect' },
]
const tab = ref<TabId>('transcript')

const summary = shallowRef<YouTubeSummary | null>(null)
const summaryLoading = ref(false)
const summaryError = ref<string | null>(null)
const summaryStale = ref(false)

async function runSummary() {
  if (summaryLoading.value) return
  summaryLoading.value = true
  summaryError.value = null
  try {
    const t = transcript.value
    const s = await generateSummary({
      videoId: videoId.value,
      url: videoUrl.value,
      title: title.value,
      duration: sourceDuration.value || duration.value || undefined,
      untimed: t?.untimed === true,
      segments: t?.status === 'ok' ? t.segments : [],
      paragraphs: t?.status === 'ok' ? cleanParagraphs.value : [],
    })
    summary.value = s
    summaryStale.value = false
  } catch (e) {
    summaryError.value = e instanceof Error ? e.message : 'Could not generate insights.'
  } finally {
    summaryLoading.value = false
  }
}

/** Open the Summary tab, generating only when there is no fresh analysis. */
function openInsights() {
  tab.value = 'summary'
  if (!summary.value || summaryStale.value) void runSummary()
}

/** Switching to Summary regenerates a stale or missing analysis. */
function selectTab(id: TabId) {
  tab.value = id
  if (id === 'summary' && (!summary.value || summaryStale.value)) void runSummary()
}

async function clearSummary() {
  await deleteSummary(videoId.value)
  summary.value = null
  summaryError.value = null
  summaryStale.value = false
}

function summaryText(s: YouTubeSummary): string {
  return [
    s.overview,
    ...s.topics.flatMap((t) => [t.title, ...t.keyPoints.map((k) => `• ${formatTime(k.startTime)} — ${k.text}`)]),
  ]
    .filter(Boolean)
    .join('\n')
}

function baseCapture(
  text: string,
  locator: YouTubeLocator,
  kind: 'ai_key_point' | 'ai_summary',
  originalText?: string,
): Capture | null {
  if (!ws.canvas) return null
  return {
    id: newId(),
    type: 'capture',
    text,
    ...(originalText ? { originalText } : {}),
    captureKind: kind,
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
    'ai_key_point',
    originalText || undefined,
  )
  if (capture) await saveCapture(capture, { noteCard: true, anchorObjectId: props.object.id })
}

async function saveSelected(points: YouTubeSummaryKeyPoint[]) {
  for (const kp of points) await saveKeyPoint(kp)
}

/**
 * Place a whole-outline capture. Transcript-grounded summaries use the cited
 * segments; video analyses use their key-point timestamps. With neither, the
 * capture is marked untimed rather than claiming 0:00.
 */
function summaryLocator(s: YouTubeSummary): YouTubeLocator {
  const ids = [...new Set(s.topics.flatMap((t) => t.keyPoints.flatMap((k) => k.segmentIds)))]
  const segs = transcript.value?.segments ?? []
  const cited = segs.filter((x) => ids.includes(x.id))
  if (cited.length) {
    return {
      kind: 'youtube',
      videoId: videoId.value,
      startTime: Math.min(...cited.map((x) => x.start)),
      endTime: Math.max(...cited.map((x) => x.start + (x.duration || 0))),
      segmentIds: ids,
    }
  }
  const points = s.topics.flatMap((t) => t.keyPoints)
  if (points.length) {
    return {
      kind: 'youtube',
      videoId: videoId.value,
      startTime: Math.min(...points.map((k) => k.startTime)),
      endTime: Math.max(...points.map((k) => k.endTime ?? k.startTime)),
      segmentIds: [],
    }
  }
  return { kind: 'youtube', videoId: videoId.value, startTime: 0, untimed: true }
}

async function saveOutline() {
  const s = summary.value
  if (!s) return
  const capture = baseCapture(summaryText(s), summaryLocator(s), 'ai_key_point')
  if (capture) await saveCapture(capture, { noteCard: true, anchorObjectId: props.object.id })
}

async function saveSummary() {
  const s = summary.value
  if (!s) return
  const capture = baseCapture(summaryText(s), summaryLocator(s), 'ai_summary')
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
    ...(transcript.value?.untimed ? { untimed: true } : {}),
    ...(first >= 0 ? { startSegment: first } : {}),
    ...(last >= 0 ? { endSegment: last } : {}),
  }
}

const adapter: CaptureAdapter<YtPosition> = {
  objectId: props.object.id,
  source: () => source.value,
  // Transcript captures stay in the transcript and sync to Notion; they do not
  // spawn a note card on the canvas for every selection.
  noteCard: false,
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

// ---------- Reveal ----------
function applyReveal(r: { sourceId: string; locator: Locator } | null) {
  if (!r || r.sourceId !== sourceId.value || r.locator.kind !== 'youtube') return
  seek(r.locator.startTime)
  if (props.fullscreen) tab.value = 'transcript'
}

// ---------- Lifecycle ----------
watch(() => notes.reveal, (r) => applyReveal(r))
watch(
  () => notes.flash,
  (f) => {
    if (f && f.objectId === props.object.id && f.locator.kind === 'youtube' && props.fullscreen) {
      tab.value = 'transcript'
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
      <div class="yt__stage">
        <div class="yt__player">
          <div :key="playerKey" ref="playerHost" class="yt__player-host" />
          <div v-if="playerError" class="yt__player-error">{{ playerError }}</div>
        </div>
      </div>

      <div v-if="fullscreen" class="yt__bar">
        <span
          class="yt__status"
          :class="`yt__status--${transcriptStatus.cls}`"
          :title="transcriptStatus.label"
          :aria-label="transcriptStatus.label"
          role="img"
        />
        <span class="yt__clock">{{ formatTime(currentTime) }} / {{ formatTime(duration || sourceDuration) }}</span>
        <span v-if="channel" class="yt__channel" :title="channel">{{ channel }}</span>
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
        <div class="yt__spacer" />
        <button class="yt__btn yt__btn--primary" @click="openInsights">
          <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
            <path d="M6 1.5 7.2 4.8 10.5 6 7.2 7.2 6 10.5 4.8 7.2 1.5 6 4.8 4.8Z" />
          </svg>
          Generate insights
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
        <button
          v-for="t in tabs"
          :id="`yt-tab-${t.id}`"
          :key="t.id"
          role="tab"
          :aria-controls="`yt-panel-${t.id}`"
          :aria-selected="tab === t.id"
          :class="{ on: tab === t.id }"
          @click="selectTab(t.id)"
        >
          {{ t.label }}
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
          :captures="captures"
          :video-url="videoUrl"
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
          v-else-if="tab === 'keypoints'"
          id="yt-panel-keypoints"
          key="keypoints"
          role="tabpanel"
          aria-label="Key points"
          mode="keypoints"
          :summary="summary"
          :loading="summaryLoading"
          :error="summaryError"
          :stale="summaryStale"
          @generate="runSummary"
          @seek="seek"
          @save-key-point="saveKeyPoint"
          @save-selected="saveSelected"
          @save-outline="saveOutline"
          @clear="clearSummary"
        />
        <YouTubeSummaryPanel
          v-else-if="tab === 'summary'"
          id="yt-panel-summary"
          key="summary"
          role="tabpanel"
          aria-label="Summary"
          mode="summary"
          :summary="summary"
          :loading="summaryLoading"
          :error="summaryError"
          :stale="summaryStale"
          @generate="runSummary"
          @seek="seek"
          @save-summary="saveSummary"
          @clear="clearSummary"
        />
        <YouTubeReflectPanel
          v-else
          id="yt-panel-reflect"
          key="reflect"
          role="tabpanel"
          aria-label="Reflect"
          :captures="captures"
          :video-id="videoId"
          :title="title"
          :source-id="sourceId"
        />
      </Transition>
    </aside>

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
.yt__stage {
  flex: 1;
  min-height: 0;
  display: grid;
  place-items: center;
}
.yt__player {
  position: relative;
  width: 100%;
  height: 100%;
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
.yt__clock {
  flex: none;
  color: var(--text-3);
  font-size: var(--text-caption);
  font-variant-numeric: tabular-nums;
}
.yt__channel {
  flex: none;
  max-width: 220px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--text-3);
  font-size: var(--text-caption);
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
.yt__spacer {
  flex: 1;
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
.yt__right {
  flex: 1 1 0;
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
  padding: 6px var(--space-2);
  border-bottom: 1px solid var(--border);
  overflow-x: auto;
  scrollbar-width: none;
}
.yt__tabs button {
  flex: 1;
  min-width: 64px;
  height: 28px;
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-medium);
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: var(--text-caption);
  white-space: nowrap;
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
  flex: 1.6 1 0;
  min-width: 0;
}
.yt--full .yt__player {
  height: auto;
  aspect-ratio: 16 / 9;
  max-height: 100%;
}
.yt.is-notes-mode .yt__right {
  cursor: text;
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
