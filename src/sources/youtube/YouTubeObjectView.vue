<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { Capture, Locator, YouTubeLocator, YouTubeObject } from '../../knowledge/models'
import { useWorkspace } from '../../stores/workspace'
import { useNotesMode } from '../../capture/notesMode'
import type { CaptureAdapter } from '../../capture/types'
import { fetchYouTubeInfo, type TranscriptSegment, type YouTubeInfo } from './transcript'
import { loadYouTubeApi, type YTNamespace, type YTPlayer } from './player'
import { formatTime } from './url'

const props = defineProps<{ object: YouTubeObject; suspended: boolean; fullscreen?: boolean }>()

const ws = useWorkspace()
const notes = useNotesMode()

const sourceId = computed(() => props.object.data.sourceId)
const source = computed(() => ws.sources.get(sourceId.value))
const videoId = computed(() => (source.value?.type === 'youtube' ? source.value.videoId : ''))
const title = computed(() => source.value?.name ?? 'YouTube')
const channel = computed(() => (source.value?.type === 'youtube' ? source.value.channelName : undefined))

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

const transcript = shallowRef<YouTubeInfo | null>(null)
const transcriptLoading = ref(false)
const transcriptError = ref<string | null>(null)
const transcriptOpen = ref(true)
const hoveredCapture = ref<Capture | null>(null)
const segmentEls = new Map<number, HTMLElement>()

const captures = computed(() =>
  [...ws.captures.values()].filter((c) => c.sourceId === sourceId.value && c.locator.kind === 'youtube'),
)

function segmentIndexAtTime(segs: TranscriptSegment[], t: number) {
  if (!segs.length) return 0
  let best = 0
  for (let i = 0; i < segs.length; i++) {
    if (segs[i].start <= t + 0.01) best = i
    else break
  }
  return best
}

/** Segment index → the capture that covers it, for persistent transcript highlights. */
const captureBySegment = computed(() => {
  const m = new Map<number, Capture>()
  const segs = transcript.value?.segments ?? []
  for (const c of captures.value) {
    const l = c.locator
    if (l.kind !== 'youtube') continue
    const start = l.startSegment ?? segmentIndexAtTime(segs, l.startTime)
    const end = l.endSegment ?? segmentIndexAtTime(segs, l.endTime ?? l.startTime)
    for (let i = start; i <= end && i < segs.length; i++) m.set(i, c)
  }
  return m
})

const activeLocator = computed<YouTubeLocator | null>(() => {
  const f = notes.flash
  if (f && f.objectId === props.object.id && f.locator.kind === 'youtube') return f.locator
  const r = notes.reveal
  if (r && r.sourceId === sourceId.value && r.locator.kind === 'youtube') return r.locator
  return null
})

const activeSegments = computed(() => {
  const l = activeLocator.value
  if (!l) return new Set<number>()
  const segs = transcript.value?.segments ?? []
  const start = l.startSegment ?? segmentIndexAtTime(segs, l.startTime)
  const end = l.endSegment ?? segmentIndexAtTime(segs, l.endTime ?? l.startTime)
  const s = new Set<number>()
  for (let i = start; i <= end && i < segs.length; i++) s.add(i)
  return s
})

const hoveredFirstSegment = computed(() => {
  const c = hoveredCapture.value
  if (!c || c.locator.kind !== 'youtube') return -1
  return c.locator.startSegment ?? segmentIndexAtTime(transcript.value?.segments ?? [], c.locator.startTime)
})

function setSegmentEl(i: number, el: Element | null) {
  if (el) segmentEls.set(i, el as HTMLElement)
  else segmentEls.delete(i)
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

async function loadTranscript() {
  if (!videoId.value) return
  transcriptLoading.value = true
  transcriptError.value = null
  try {
    const info = await fetchYouTubeInfo(videoId.value)
    transcript.value = info
    if (info.title || info.channelName || info.duration || info.thumbnailUrl) {
      ws.updateYouTubeMeta(sourceId.value, {
        title: info.title,
        channelName: info.channelName,
        duration: info.duration,
        thumbnailUrl: info.thumbnailUrl,
      })
    }
    applyReveal(notes.reveal)
  } catch (e) {
    transcriptError.value = e instanceof Error ? e.message : 'Could not load the transcript.'
  } finally {
    transcriptLoading.value = false
  }
}

function applyReveal(r: { sourceId: string; locator: Locator } | null) {
  if (!r || r.sourceId !== sourceId.value || r.locator.kind !== 'youtube') return
  seek(r.locator.startTime)
  transcriptOpen.value = true
}

interface YouTubePosition {
  segment: number
  offset: number
}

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

function hitTest(x: number, y: number): YouTubePosition | null {
  for (const [i, el] of segmentEls) {
    const r = el.getBoundingClientRect()
    if (y >= r.top && y <= r.bottom && x >= r.left - 20 && x <= r.right + 20) {
      const textEl = el.querySelector<HTMLElement>('.yt__text')
      return { segment: i, offset: textEl ? caretOffset(textEl, x, y) : 0 }
    }
  }
  return null
}

function extractText(segs: TranscriptSegment[], start: YouTubePosition, end: YouTubePosition): string {
  let out = ''
  for (let i = start.segment; i <= end.segment; i++) {
    const s = segs[i].text
    const a = i === start.segment ? start.offset : 0
    const b = i === end.segment ? end.offset : s.length
    out += s.slice(a, b)
    if (i < end.segment) out += ' '
  }
  return out.replace(/\s+/g, ' ').trim()
}

function globalOffset(segs: TranscriptSegment[], pos: YouTubePosition): number {
  let n = 0
  for (let i = 0; i < pos.segment; i++) n += segs[i].text.length + 1
  return n + pos.offset
}

const adapter: CaptureAdapter<YouTubePosition> = {
  objectId: props.object.id,
  source: () => source.value,
  noteCard: true,
  hitTest,
  async resolve(a, b) {
    const [start, end] =
      a.segment < b.segment || (a.segment === b.segment && a.offset <= b.offset) ? [a, b] : [b, a]
    if (start.segment === end.segment && start.offset === end.offset) return null
    const info = transcript.value
    if (!info) return null
    const text = extractText(info.segments, start, end)
    if (!text) return null
    const startSeg = info.segments[start.segment]
    const endSeg = info.segments[end.segment]
    const locator: YouTubeLocator = {
      kind: 'youtube',
      videoId: videoId.value,
      startTime: startSeg.start,
      endTime: endSeg.start + endSeg.duration,
      transcriptStartOffset: globalOffset(info.segments, start),
      transcriptEndOffset: globalOffset(info.segments, end),
      startSegment: start.segment,
      endSegment: end.segment,
    }
    return { text, locator }
  },
}

function onTranscriptPointerDown(e: PointerEvent) {
  if (!notes.enabled || e.button !== 0) return
  e.preventDefault()
  window.getSelection()?.removeAllRanges()
  notes.handlePoint(adapter, e.clientX, e.clientY, e.shiftKey)
}

function onSegMove(i: number) {
  if (!notes.enabled) return
  hoveredCapture.value = captureBySegment.value.get(i) ?? null
}

function onSegLeave() {
  hoveredCapture.value = null
}

async function deleteHovered() {
  const c = hoveredCapture.value
  if (!c) return
  hoveredCapture.value = null
  await ws.deleteCapture(c.id)
}

watch(() => notes.reveal, (r) => applyReveal(r))
watch(
  () => notes.flash,
  (f) => {
    if (f && f.objectId === props.object.id && f.locator.kind === 'youtube') transcriptOpen.value = true
  },
)
watch(
  () => notes.enabled,
  (on) => {
    if (!on) hoveredCapture.value = null
  },
)
watch(videoId, async () => {
  destroyPlayer()
  playerKey.value++
  await nextTick()
  void createPlayer()
  void loadTranscript()
})
watch(transcript, () => applyReveal(notes.reveal))

onMounted(() => {
  void createPlayer()
  void loadTranscript()
})
onBeforeUnmount(() => {
  destroyPlayer()
  segmentEls.clear()
})
</script>

<template>
  <div class="yt" :class="{ 'is-notes-mode': notes.enabled }">
    <div class="yt__player">
      <div :key="playerKey" ref="playerHost" class="yt__player-host" />
      <div v-if="playerError" class="yt__player-error">{{ playerError }}</div>
    </div>

    <div class="yt__meta">
      <div class="yt__titles">
        <strong :title="title">{{ title }}</strong>
        <span v-if="channel">{{ channel }}</span>
      </div>
      <span class="yt__clock">{{ formatTime(currentTime) }} / {{ formatTime(duration) }}</span>
      <button class="yt__btn" :class="{ on: transcriptOpen }" @click="transcriptOpen = !transcriptOpen">Transcript</button>
      <button class="yt__btn" :class="{ on: notes.enabled }" @click="notes.setEnabled(!notes.enabled)">Notes Mode</button>
    </div>

    <div
      v-if="transcriptOpen"
      class="yt__transcript"
      data-scrollable
      @pointerdown="onTranscriptPointerDown"
      @pointerleave="onSegLeave"
    >
      <div v-if="transcriptLoading" class="yt__state">Loading transcript…</div>
      <div v-else-if="transcriptError" class="yt__state yt__state--error">
        <span>{{ transcriptError }}</span>
        <button @click="loadTranscript">Retry</button>
      </div>
      <div v-else-if="!transcript?.transcriptAvailable" class="yt__state">
        {{ transcript?.transcriptReason ?? "Transcript unavailable. You can still watch the video, but transcript capture isn't available for this source." }}
      </div>
      <div v-else class="yt__segments">
        <div
          v-for="(seg, i) in transcript?.segments ?? []"
          :key="i"
          :ref="(el) => setSegmentEl(i, el as Element | null)"
          class="yt__seg"
          :class="{ captured: captureBySegment.has(i), active: activeSegments.has(i) }"
          @click="seek(seg.start)"
          @pointermove="onSegMove(i)"
        >
          <span class="yt__time">{{ formatTime(seg.start) }}</span>
          <span class="yt__text">{{ seg.text }}</span>
          <button
            v-if="notes.enabled && hoveredCapture && i === hoveredFirstSegment"
            type="button"
            class="yt__delete"
            title="Delete capture"
            aria-label="Delete capture"
            @pointerdown.stop
            @click.stop="deleteHovered"
          >
            ×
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
}
.yt__player {
  position: relative;
  flex: none;
  width: 100%;
  aspect-ratio: 16 / 9;
  max-height: 62%;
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
.yt__meta {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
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
.yt__transcript {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 8px 12px;
}
.yt.is-notes-mode .yt__seg {
  cursor: text;
}
.yt.is-notes-mode .yt__text {
  user-select: none;
}
.yt__segments {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.yt__seg {
  position: relative;
  display: flex;
  gap: 8px;
  padding: 4px 6px;
  border-radius: 5px;
  cursor: pointer;
  line-height: 1.45;
}
.yt__seg:hover {
  background: var(--hover);
}
.yt__seg.captured {
  background: var(--capture-hl);
}
.yt__seg.active {
  background: var(--capture-flash);
}
.yt__time {
  flex: none;
  width: 44px;
  padding-top: 2px;
  color: var(--text-3);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.yt__text {
  flex: 1;
  min-width: 0;
  color: var(--text);
  font-size: 13px;
}
.yt__delete {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 18px;
  height: 18px;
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
.yt__delete:hover {
  filter: brightness(1.1);
}
.yt__state {
  padding: 16px;
  color: var(--text-2);
  font-size: 12.5px;
  line-height: 1.5;
  text-align: center;
}
.yt__state--error {
  color: var(--danger);
}
.yt__state button {
  margin-top: 8px;
  padding: 3px 10px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
</style>
