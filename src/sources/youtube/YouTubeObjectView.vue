<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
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
import {
  aiTranscriptProvider,
  allowAiTranscriptRetry,
  loadTranscript,
  saveAiTranscript,
  saveManualTranscript,
  shouldAttemptAiTranscript,
  type ImportFormat,
} from './transcript'
import { cleanTranscript } from './cleanTranscript'
import { resolveSelection, type DomPosition, type YtPosition } from './selection'
import { deleteSummary, generateSummary, getCachedSummary, isSummaryStale } from './summary'
import { loadYouTubeApi, type YTNamespace, type YTPlayer } from './player'
import { createPlayerHost, removePlayerHost } from './playerPortal'
import { formatTime, youtubeWatchUrl } from './url'
import YouTubeTranscriptPanel from './YouTubeTranscriptPanel.vue'
import YouTubeSummaryPanel from './YouTubeSummaryPanel.vue'
import YouTubeSavedPanel from './YouTubeSavedPanel.vue'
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
// The player iframe lives in the portal layer, outside the transformed canvas
// world (see playerPortal.ts). This element only marks where it belongs: the
// portal reads its rect every frame and positions the host on top of it.
const playerStage = ref<HTMLElement | null>(null)
let playerHost: HTMLElement | null = null
/** The portal host, reactive, so the full-screen overlay can teleport into it. */
const playerHostEl = shallowRef<HTMLElement | null>(null)
let playerGeneration = 0
const player = shallowRef<YTPlayer | null>(null)
const ready = ref(false)
const playerError = ref<string | null>(null)
const duration = ref(0)
const currentTime = ref(0)
const playing = ref(false)
const momentToast = ref<{ text: string; captureId: string } | null>(null)
let momentTimer: number | undefined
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

/** A fresh slot in the portal layer; the old host, if any, is dropped. */
function mountPlayerHost() {
  playerGeneration++
  playerHost = playerStage.value ? createPlayerHost(props.object.id, playerStage.value) : null
  playerHostEl.value = playerHost
  return playerHost
}

async function createPlayer() {
  // The API replaces whatever element it mounts into, so it gets a sacrificial
  // wrapper inside the tracked host slot; the slot itself is never moved.
  const host = playerHost
  const generation = playerGeneration
  if (!host || !videoId.value) return
  playerError.value = null
  try {
    yt = await loadYouTubeApi()
    if (generation !== playerGeneration) return // a newer player took over
    const mountTarget = document.createElement('div')
    host.appendChild(mountTarget)
    player.value = new yt.Player(mountTarget, {
      videoId: videoId.value,
      playerVars: { rel: 0, modestbranding: 1, playsinline: 1, fs: 0 },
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

// ---------- Automatic AI transcript fallback ----------
// When captions are blocked or absent, Gemini generates a timestamped
// transcript automatically (at most once per browser session); manual import
// stays available as the fallback. The stored row is marked `ai` so the UI
// labels it a model transcription, not verbatim captions.
const aiTranscriptLoading = ref(false)
const aiTranscriptError = ref<string | null>(null)

const cleanParagraphs = computed(() =>
  transcript.value?.status === 'ok' ? cleanTranscript(transcript.value.segments) : [],
)

const captures = computed(() =>
  [...ws.captures.values()].filter((c) => c.sourceId === sourceId.value && c.locator.kind === 'youtube'),
)

/** User-saved moments and selections, excluding AI suggestions. */
const savedCount = computed(
  () =>
    captures.value.filter(
      (c) => c.captureKind !== 'ai_key_point' && c.captureKind !== 'ai_summary',
    ).length,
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
  if (aiTranscriptLoading.value) return { cls: 'loading', label: 'Generating transcript with Gemini' }
  if (transcript.value?.status === 'ok') {
    const label =
      transcript.value.source === 'ai'
        ? `AI-generated transcript · ${transcript.value.segments.length} segments`
        : `${transcript.value.segments.length} transcript segments`
    return { cls: 'ok', label }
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
      // Captions are gone (blocked or absent): generate a transcript with
      // Gemini automatically, at most once per session. Manual import stays
      // available as the fallback if generation fails.
      if (t.status === 'blocked' || t.status === 'no_captions') void attemptAiTranscript()
    } else {
      applyReveal(notes.reveal)
    }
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

/**
 * Generate a transcript with Gemini and store it. Called automatically when
 * captions are blocked or absent; the once-per-session guard lives in
 * `shouldAttemptAiTranscript`, and `force` (the Retry button) re-allows it.
 */
async function attemptAiTranscript(force = false) {
  if (!videoId.value || aiTranscriptLoading.value) return
  if (force) allowAiTranscriptRetry(videoId.value)
  if (!shouldAttemptAiTranscript(videoId.value)) return
  aiTranscriptLoading.value = true
  aiTranscriptError.value = null
  try {
    const res = await aiTranscriptProvider.generate(videoId.value, {
      url: videoUrl.value,
      title: title.value === 'YouTube' ? undefined : title.value,
      duration: duration.value || sourceDuration.value || undefined,
    })
    const t = await saveAiTranscript(videoId.value, res.segments)
    transcript.value = t
    transcriptError.value = null
    const cached = await getCachedSummary(videoId.value)
    if (cached) {
      summary.value = cached
      summaryStale.value = isSummaryStale(cached, t.hash)
    }
  } catch (e) {
    aiTranscriptError.value = e instanceof Error ? e.message : 'Gemini could not generate a transcript.'
  } finally {
    aiTranscriptLoading.value = false
  }
}

/** Retry re-runs the automatic chain: captions first, then Gemini. */
async function retryTranscript() {
  aiTranscriptError.value = null
  if (videoId.value) allowAiTranscriptRetry(videoId.value)
  await loadTranscriptData(true)
}

async function onLanguage(code: string) {
  language.value = code
  await loadTranscriptData(true)
}

// ---------- Import ----------
const importOpen = ref(false)
const importMode = ref<'paste' | 'file'>('paste')
const importError = ref<string | null>(null)
const importing = ref(false)

function openImport(mode: 'paste' | 'file' = 'paste') {
  importMode.value = mode
  importOpen.value = true
  importError.value = null
}

async function onImport(text: string, format?: ImportFormat) {
  importing.value = true
  importError.value = null
  try {
    const t = await saveManualTranscript(videoId.value, text, language.value, format)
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
type TabId = 'transcript' | 'saved' | 'summary' | 'reflect'
const tabs: Array<{ id: TabId; label: string }> = [
  { id: 'transcript', label: 'Transcript' },
  { id: 'saved', label: 'Saved' },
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
  // A saved Gemini summary keeps its provenance label so the capture is never
  // mistaken for a verbatim transcript, wherever it is displayed later.
  const gemini = s.analysisSource === 'gemini' || s.provider === 'gemini'
  const stamp = (k: YouTubeSummaryKeyPoint) => `${gemini ? '≈ ' : ''}${formatTime(k.startTime)}`
  return [
    gemini ? 'AI-generated insight (from the video via Gemini; not a verbatim transcript):' : '',
    s.overview,
    ...s.topics.flatMap((t) => [t.title, ...t.keyPoints.map((k) => `• ${stamp(k)} — ${k.text}`)]),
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

async function saveSummary() {
  const s = summary.value
  if (!s) return
  const capture = baseCapture(summaryText(s), summaryLocator(s), 'ai_summary')
  if (capture) await saveCapture(capture, { noteCard: true, anchorObjectId: props.object.id })
}

// ---------- Store moment ----------
function showCaptureToast(capture: Capture, tappedAt?: number) {
  const at = formatTime(tappedAt ?? (capture.locator.kind === 'youtube' ? capture.locator.startTime : 0))
  const label = capture.captureMode === 'selection' ? 'Selection saved' : 'Moment saved'
  momentToast.value = { text: `${label} · ${at}`, captureId: capture.id }
  clearTimeout(momentTimer)
  momentTimer = window.setTimeout(() => (momentToast.value = null), 6000)
}

function undoMoment() {
  if (!momentToast.value) return
  const id = momentToast.value.captureId
  momentToast.value = null
  clearTimeout(momentTimer)
  void ws.deleteCapture(id)
}

// How far back Store moment looks; the point you just heard sits in this window.
const LOOKBACK_CHOICES = [30, 45, 60, 90] as const
/** Seconds after the tap kept too, so a sentence you're mid-way through still counts. */
const AFTER_TAP_SECONDS = 2
function readLookback(): number {
  try {
    const v = Number(localStorage.getItem('bc.momentLookback'))
    return (LOOKBACK_CHOICES as readonly number[]).includes(v) ? v : 45
  } catch {
    return 45
  }
}
const lookback = ref(readLookback())
watch(lookback, (v) => {
  try {
    localStorage.setItem('bc.momentLookback', String(v))
  } catch {}
})

/**
 * One tap (or S): save the last `lookback` seconds as a moment. Saving never
 * waits on AI or the transcript; the moment syncs to Notion right away as a
 * bookmark. Finding the point in it is a separate step, done later.
 */
async function storeMoment() {
  if (!ws.canvas || !source.value) return
  const t = currentTime.value
  const start = Math.max(0, t - lookback.value)
  const end = duration.value ? Math.min(duration.value, t + AFTER_TAP_SECONDS) : t + AFTER_TAP_SECONDS
  // The window's own transcript text, when it's timed: verbatim words for path A.
  const timed = transcript.value?.status === 'ok' && !transcript.value.untimed
  const segs = timed
    ? (transcript.value?.segments ?? []).filter((s) => s.start < end && s.start + Math.max(s.duration, 0.5) > start)
    : []
  const words = segs.map((s) => s.text).join(' ').replace(/\s+/g, ' ').trim()
  const all = transcript.value?.segments ?? []
  const first = segs.length ? all.indexOf(segs[0]) : -1
  const last = segs.length ? all.indexOf(segs[segs.length - 1]) : -1
  const now = Date.now()
  const capture: Capture = {
    id: newId(),
    type: 'capture',
    text: `Moment at ${formatTime(t)}`,
    ...(words ? { originalText: words } : {}),
    captureKind: 'moment',
    captureMode: 'moment',
    sourceId: sourceId.value,
    sourceType: 'youtube',
    sourceName: title.value,
    locator: {
      kind: 'youtube',
      videoId: videoId.value,
      startTime: start,
      endTime: end,
      segmentIds: segs.map((s) => s.id),
      ...(words && transcript.value?.source === 'ai' ? { aiTranscript: true } : {}),
      ...(first >= 0 ? { startSegment: first } : {}),
      ...(last >= 0 ? { endSegment: last } : {}),
    },
    canvasId: ws.canvas.id,
    ...(source.value.knowledgePageId ? { knowledgePageId: source.value.knowledgePageId } : {}),
    createdAt: now,
  }
  const ok = await saveCapture(capture, { noteCard: false })
  if (!ok) return
  showCaptureToast(capture, t)
}

// S saves a moment while this video is the frontmost window, so it works
// without clicking the button. Typing in a field is never intercepted.
function isFrontmost() {
  let top = -Infinity
  for (const o of ws.objects.values()) top = Math.max(top, o.z)
  return props.object.z >= top
}
// Clicking the player hands keyboard focus to the YouTube iframe, and keys
// pressed there never reach this page. Take focus back so S keeps working.
function reclaimFocus() {
  setTimeout(() => {
    if (document.activeElement instanceof HTMLIFrameElement) document.activeElement.blur()
  }, 0)
}
function onStoreKey(e: KeyboardEvent) {
  const key = e.key.toLowerCase()
  if ((key !== 's' && key !== 'f') || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return
  if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]')) return
  // In full screen only this video is visible, so it gets the keys.
  if (!hostFullscreen.value && (!isFrontmost() || !ready.value)) return
  e.preventDefault()
  if (key === 'f') void toggleFullscreen()
  else if (ready.value) void storeMoment()
}

// ---------- Full screen ----------
// BrainCache's own full screen instead of YouTube's (turned off with fs: 0):
// the portal host goes full screen, so Store moment and its toast stay on
// screen over the video, and S keeps working. Named `hostFullscreen` so it
// never shadows the `fullscreen` prop: the prop is the window's maximized
// state and owns the bar, the research panel and the yt--full layout.
const hostFullscreen = ref(false)
function onFullscreenChange() {
  hostFullscreen.value = !!playerHost && document.fullscreenElement === playerHost
  if (hostFullscreen.value) reclaimFocus()
}
async function toggleFullscreen() {
  try {
    if (hostFullscreen.value) await document.exitFullscreen()
    else await playerHost?.requestFullscreen()
  } catch {
    /* refused (e.g. not from a click or key press) */
  }
}

// ---------- Save selection ----------
function toYtPosition(p: DomPosition): YtPosition {
  return p.kind === 'clean'
    ? { kind: 'clean', paragraph: p.index, offset: p.offset }
    : { kind: 'raw', segment: p.index, offset: p.offset }
}

/** Save exactly the text the user selected, with its original segment range. */
async function saveSelection(payload: { a: DomPosition; b: DomPosition }) {
  if (!ws.canvas || !source.value) return
  const segs = transcript.value?.segments ?? []
  if (!segs.length) return
  const sel = resolveSelection(
    cleanParagraphs.value,
    segs,
    toYtPosition(payload.a),
    toYtPosition(payload.b),
  )
  if (!sel) return
  const capture: Capture = {
    id: newId(),
    type: 'capture',
    text: sel.text,
    ...(sel.originalText ? { originalText: sel.originalText } : {}),
    captureKind: 'transcript_excerpt',
    captureMode: 'selection',
    sourceId: sourceId.value,
    sourceType: 'youtube',
    sourceName: title.value,
    locator: buildLocator(sel.segmentIds, sel.startTime, sel.endTime),
    canvasId: ws.canvas.id,
    ...(source.value.knowledgePageId ? { knowledgePageId: source.value.knowledgePageId } : {}),
    createdAt: Date.now(),
  }
  const ok = await saveCapture(capture, { noteCard: false })
  if (ok) showCaptureToast(capture)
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
    ...(transcript.value?.source === 'ai' ? { aiTranscript: true } : {}),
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
      captureMode: 'selection',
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
watch(videoId, () => {
  destroyPlayer()
  mountPlayerHost()
  transcript.value = null
  summary.value = null
  summaryStale.value = false
  summaryError.value = null
  void createPlayer()
  void loadTranscriptData()
})
watch(transcript, () => applyReveal(notes.reveal))

onMounted(() => {
  mountPlayerHost()
  void createPlayer()
  void loadTranscriptData()
  window.addEventListener('keydown', onStoreKey)
  window.addEventListener('blur', reclaimFocus)
  document.addEventListener('fullscreenchange', onFullscreenChange)
})
onBeforeUnmount(() => {
  if (hostFullscreen.value) void document.exitFullscreen().catch(() => {})
  window.removeEventListener('keydown', onStoreKey)
  window.removeEventListener('blur', reclaimFocus)
  document.removeEventListener('fullscreenchange', onFullscreenChange)
  clearTimeout(momentTimer)
  destroyPlayer()
  removePlayerHost(props.object.id)
})
</script>

<template>
  <div class="yt" :class="{ 'yt--full': fullscreen, 'yt--notes': notes.enabled }">
    <div class="yt__main">
      <div class="yt__stage">
        <div ref="playerStage" class="yt__player">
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
        <label class="yt__lookback" title="How far back Store moment looks for the point you just heard">
          <span>Last</span>
          <select v-model.number="lookback" aria-label="Store moment looks back">
            <option v-for="s in LOOKBACK_CHOICES" :key="s" :value="s">{{ s }}s</option>
          </select>
        </label>
        <button class="yt__btn yt__btn--primary" :disabled="!ready" title="Store moment (S)" @click="storeMoment">
          <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
            <path d="M3 1.5h6v9L6 8.2 3 10.5z" />
          </svg>
          Store moment <kbd class="yt__kbd">S</kbd>
        </button>
        <button class="yt__btn yt__btn--icon" :disabled="!ready" title="Full screen (F)" aria-label="Full screen" @click="toggleFullscreen">
          <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
            <path d="M1.5 4.5v-3h3M7.5 1.5h3v3M10.5 7.5v3h-3M4.5 10.5h-3v-3" />
          </svg>
        </button>
        <button class="yt__btn" @click="openInsights">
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
          <span v-if="t.id === 'saved' && savedCount" class="yt__count">{{ savedCount }}</span>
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
          :ai-loading="aiTranscriptLoading"
          :ai-error="aiTranscriptError"
          :view-mode="viewMode"
          :clean-paragraphs="cleanParagraphs"
          :captured-segment-ids="capturedSegmentIds"
          :active-segment-ids="activeSegmentIds"
          :capture-by-segment="captureBySegment"
          :captures="captures"
          :video-url="videoUrl"
          :current-time="currentTime"
          :notes-enabled="notes.enabled"
          @update:view-mode="viewMode = $event"
          @language="onLanguage"
          @retry="retryTranscript"
          @import="openImport"
          @paste="openImport('paste')"
          @import-file="openImport('file')"
          @seek="seek"
          @point="onPoint"
          @selection="saveSelection"
          @delete-capture="ws.deleteCapture($event)"
        />
        <YouTubeSavedPanel
          v-else-if="tab === 'saved'"
          id="yt-panel-saved"
          key="saved"
          role="tabpanel"
          aria-label="Saved moments"
          :captures="captures"
          :source-id="sourceId"
          @seek="seek"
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

    <Teleport v-if="hostFullscreen && playerHostEl" :to="playerHostEl">
      <div class="yt__fs">
        <div v-if="momentToast" class="yt__fs-toast" role="status">
          <span>{{ momentToast.text }}</span>
          <button @click="undoMoment">Undo</button>
        </div>
        <button class="yt__fs-btn yt__fs-btn--primary" @click="storeMoment">Store moment <kbd>S</kbd></button>
        <button class="yt__fs-btn" title="Exit full screen (Esc)" @click="toggleFullscreen">Exit <kbd>Esc</kbd></button>
      </div>
    </Teleport>

    <Transition name="yt-toast">
      <div v-if="momentToast && !hostFullscreen" class="yt__toast" role="status">
        <span>{{ momentToast.text }}</span>
        <button @click="undoMoment">Undo</button>
      </div>
    </Transition>

    <YouTubeImportDialog
      v-if="importOpen"
      :mode="importMode"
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
/* The player itself lives in the portal layer and covers this element; when
   the host is hidden (window covered, scan-in, drag suspension), a quiet wash
   keeps the video area from reading as a dead black box. */
.yt__player.yt-player-away::after {
  content: '';
  position: absolute;
  inset: 0;
  background: var(--suspended-bg);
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
.yt__lookback {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text-3);
  font-size: var(--text-caption);
}
.yt__lookback select {
  height: 30px;
  padding: 0 var(--space-1);
  border: 1px solid var(--border);
  border-radius: var(--radius-medium);
  background: transparent;
  color: var(--text-2);
  font: inherit;
  cursor: pointer;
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
.yt__kbd {
  margin-left: 2px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid currentColor;
  font: 600 10px/14px ui-monospace, Consolas, monospace;
  opacity: 0.7;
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
.yt__btn--icon {
  padding-left: 7px;
  padding-right: 7px;
}
/* Over the video in full screen (teleported into the portal host). */
.yt__fs {
  position: absolute;
  top: 14px;
  right: 14px;
  display: flex;
  align-items: center;
  gap: 8px;
  z-index: 2;
  opacity: 0.55;
  transition: opacity 0.15s ease;
}
.yt__fs:hover,
.yt__fs:has(.yt__fs-toast) {
  opacity: 1;
}
.yt__fs-btn,
.yt__fs-toast {
  height: 34px;
  padding: 0 12px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 9px;
  background: rgba(20, 20, 24, 0.82);
  color: #fff;
  font: 500 13px/32px system-ui, sans-serif;
  backdrop-filter: blur(6px);
}
.yt__fs-btn {
  cursor: pointer;
}
.yt__fs-btn--primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-text);
}
.yt__fs-btn kbd {
  margin-left: 6px;
  opacity: 0.7;
  font: inherit;
  font-size: 11px;
}
.yt__fs-toast {
  display: flex;
  align-items: center;
  gap: 10px;
}
.yt__fs-toast button {
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  cursor: pointer;
}
.yt__toast {
  position: absolute;
  left: 50%;
  bottom: 16px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  background: var(--surface);
  color: var(--text);
  font-size: var(--text-caption);
  box-shadow: var(--shadow-pop);
  z-index: 6;
}
.yt__toast button {
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--accent);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.yt__toast button:hover {
  background: var(--hover);
}
.yt-toast-enter-active,
.yt-toast-leave-active {
  transition:
    opacity var(--duration-base) var(--ease-out),
    transform var(--duration-base) var(--ease-out);
}
.yt-toast-enter-from,
.yt-toast-leave-to {
  opacity: 0;
  transform: translate(-50%, 6px);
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
.yt__count {
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--accent);
  color: var(--accent-text);
  font-size: 9.5px;
  line-height: 15px;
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
