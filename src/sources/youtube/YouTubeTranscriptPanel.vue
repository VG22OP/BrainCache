<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Capture, CleanParagraph, TranscriptSegment, YouTubeTranscript } from '../../knowledge/models'
import { formatTime } from './url'

const props = defineProps<{
  transcript: YouTubeTranscript | null
  loading: boolean
  error: string | null
  viewMode: 'clean' | 'raw'
  cleanParagraphs: CleanParagraph[]
  capturedSegmentIds: Set<string>
  activeSegmentIds: Set<string>
  captureBySegment: Map<string, Capture>
  notesEnabled: boolean
}>()

const emit = defineEmits<{
  'update:viewMode': [mode: 'clean' | 'raw']
  language: [code: string]
  retry: []
  import: []
  seek: [seconds: number]
  point: [event: PointerEvent]
  'delete-capture': [captureId: string]
}>()

const hoveredCaptureId = ref<string | null>(null)

const segments = computed<TranscriptSegment[]>(() => props.transcript?.segments ?? [])
const tracks = computed(() => props.transcript?.tracks ?? [])
const hasTranscript = computed(() => props.transcript?.status === 'ok' && segments.value.length > 0)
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
</script>

<template>
  <div class="tp" @pointerdown="onPointerDown" @pointerleave="hoveredCaptureId = null">
    <div class="tp__toolbar" @pointerdown.stop>
      <div class="tp__modes" role="group" aria-label="Transcript view">
        <button :class="{ on: viewMode === 'clean' }" @click="emit('update:viewMode', 'clean')">Clean</button>
        <button :class="{ on: viewMode === 'raw' }" @click="emit('update:viewMode', 'raw')">Raw</button>
      </div>
      <select
        v-if="tracks.length > 1"
        class="tp__lang"
        :value="transcript?.language"
        title="Transcript language"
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

    <div v-if="loading" class="tp__state">Loading transcript…</div>

    <div v-else-if="!hasTranscript" class="tp__state tp__state--error">
      <strong>Transcript unavailable</strong>
      <p>{{ error ?? 'BrainCache could not retrieve captions for this video.' }}</p>
      <div class="tp__actions">
        <button @click="emit('retry')">Retry</button>
        <button @click="emit('import')">Import transcript</button>
      </div>
      <p class="tp__hint">
        YouTube can block server-side caption downloads. You can paste the transcript from YouTube's
        “Show transcript” panel, or configure a transcript provider on the local server.
      </p>
    </div>

    <div v-else-if="viewMode === 'clean'" class="tp__list" data-scrollable>
      <div
        v-for="(p, i) in cleanParagraphs"
        :key="p.id"
        class="tp__para"
        :class="{ captured: paragraphCaptured(p), active: paragraphActive(p) }"
        :data-clean-index="i"
        :data-segment-ids="p.segmentIds.join(',')"
        @click="emit('seek', p.startTime)"
        @pointermove="onHover(p.segmentIds)"
      >
        <span class="tp__time">{{ formatTime(p.startTime) }}</span>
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

    <div v-else class="tp__list" data-scrollable>
      <div
        v-for="(s, i) in segments"
        :key="s.id"
        class="tp__seg"
        :class="{ captured: segmentCaptured(s), active: segmentActive(s) }"
        :data-segment-index="i"
        :data-segment-ids="s.id"
        @click="emit('seek', s.start)"
        @pointermove="onHover([s.id])"
      >
        <span class="tp__time">{{ formatTime(s.start) }}</span>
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
  gap: 8px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
}
.tp__modes {
  display: flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 7px;
}
.tp__modes button {
  height: 22px;
  padding: 0 9px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.tp__modes button.on {
  background: var(--accent-soft);
  color: var(--accent);
}
.tp__lang {
  min-width: 0;
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text-2);
  font: inherit;
  font-size: 11.5px;
}
.tp__import {
  margin-left: auto;
  height: 26px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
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
.tp__state {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 18px 16px;
  color: var(--text-2);
  font-size: 12.5px;
  line-height: 1.5;
  text-align: center;
}
.tp__state strong {
  display: block;
  margin-bottom: 6px;
  color: var(--text);
  font-size: 13px;
}
.tp__state p {
  margin: 0 auto;
  max-width: 460px;
}
.tp__state--error {
  color: var(--text-2);
}
.tp__actions {
  display: flex;
  justify-content: center;
  gap: 8px;
  margin-top: 12px;
}
.tp__actions button {
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--border-strong);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.tp__actions button:hover {
  background: var(--hover);
}
.tp__hint {
  margin-top: 12px !important;
  color: var(--text-3);
  font-size: 11.5px;
}
.tp__list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px 8px 14px;
}
.tp__para,
.tp__seg {
  position: relative;
  display: flex;
  gap: 8px;
  padding: 5px 6px;
  border-radius: 5px;
  cursor: pointer;
  line-height: 1.5;
}
.tp__para {
  margin-bottom: 4px;
}
.tp__para:hover,
.tp__seg:hover {
  background: var(--hover);
}
.tp__para.captured,
.tp__seg.captured {
  background: var(--capture-hl);
}
.tp__para.active,
.tp__seg.active {
  background: var(--capture-flash);
}
.tp__time {
  flex: none;
  width: 44px;
  padding-top: 2px;
  color: var(--text-3);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.tp__text {
  flex: 1;
  min-width: 0;
  color: var(--text);
  font-size: 13px;
}
.tp__delete {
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
.tp__delete:hover {
  filter: brightness(1.1);
}
</style>
