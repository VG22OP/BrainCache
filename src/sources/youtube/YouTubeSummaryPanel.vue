<script setup lang="ts">
import type { YouTubeSummary, YouTubeSummaryKeyPoint } from '../../knowledge/models'
import { formatTime } from './url'

defineProps<{
  summary: YouTubeSummary | null
  loading: boolean
  error: string | null
  stale: boolean
  hasTranscript: boolean
}>()

const emit = defineEmits<{
  generate: []
  seek: [seconds: number]
  'save-key-point': [keyPoint: YouTubeSummaryKeyPoint]
  'save-outline': []
  clear: []
}>()

function delay(i: number) {
  return `${Math.min(i, 10) * 24}ms`
}
</script>

<template>
  <div class="sp" data-scrollable>
    <div v-if="!hasTranscript" class="sp__state" role="status">
      <span class="sp__state-icon" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="16" height="16">
          <path d="M4 2h5l3 3v9H4z" />
          <path d="M9 2v3h3M6 8h4M6 11h4" />
        </svg>
      </span>
      <strong>No transcript yet</strong>
      <p>BrainCache summarizes the transcript, never the video's title or thumbnail. Add a transcript first.</p>
    </div>

    <div v-else-if="loading" class="sp__skeleton" role="status" aria-label="Generating summary">
      <div class="sp__skeleton-line" style="width: 92%" />
      <div class="sp__skeleton-line" style="width: 76%" />
      <div class="sp__skeleton-block" />
      <div class="sp__skeleton-block" />
    </div>

    <div v-else-if="error" class="sp__state sp__state--error" role="alert">
      <span class="sp__state-icon sp__state-icon--error" aria-hidden="true">!</span>
      <strong>Summary unavailable</strong>
      <p>{{ error }}</p>
      <button class="sp__btn" @click="emit('generate')">Try again</button>
    </div>

    <template v-else-if="summary">
      <div v-if="stale" class="sp__stale" role="status">
        The transcript changed since this summary was generated.
        <button @click="emit('generate')">Regenerate</button>
      </div>

      <p v-if="summary.overview" class="sp__overview">{{ summary.overview }}</p>

      <section
        v-for="(topic, ti) in summary.topics"
        :key="topic.id"
        class="sp__topic"
        :style="{ animationDelay: delay(ti) }"
      >
        <h4>{{ topic.title }}</h4>
        <ul>
          <li
            v-for="(kp, ki) in topic.keyPoints"
            :key="kp.id"
            :style="{ animationDelay: delay(ti + ki) }"
          >
            <button
              class="sp__stamp"
              :title="`Seek to ${formatTime(kp.startTime)}`"
              :aria-label="`Seek to ${formatTime(kp.startTime)}`"
              @click="emit('seek', kp.startTime)"
            >
              {{ formatTime(kp.startTime) }}
            </button>
            <span class="sp__point">{{ kp.text }}</span>
            <button class="sp__save" title="Save this key point as a capture" @click="emit('save-key-point', kp)">
              Save
            </button>
          </li>
        </ul>
      </section>

      <div class="sp__footer">
        <button class="sp__btn" @click="emit('save-outline')">Save outline</button>
        <button class="sp__btn sp__btn--ghost" @click="emit('generate')">Regenerate</button>
        <button class="sp__btn sp__btn--ghost" @click="emit('clear')">Clear</button>
      </div>
      <p class="sp__note">
        AI-generated from the transcript · {{ summary.model ?? summary.provider }}. Not a verbatim quote.
      </p>
    </template>

    <div v-else class="sp__state">
      <span class="sp__state-icon" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="16" height="16">
          <path d="M8 2 9.6 6.4 14 8 9.6 9.6 8 14 6.4 9.6 2 8 6.4 6.4Z" />
        </svg>
      </span>
      <strong>Turn this video into an outline</strong>
      <p>BrainCache groups the transcript into topics and timestamped key points. Nothing is generated until you ask.</p>
      <button class="sp__btn" @click="emit('generate')">Summarize video</button>
    </div>
  </div>
</template>

<style scoped>
.sp {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-3) var(--space-4) var(--space-6);
  color: var(--text);
  font-size: var(--text-small);
  line-height: 1.55;
}
.sp__state {
  padding: var(--space-6) var(--space-2);
  color: var(--text-2);
  text-align: center;
}
.sp__state-icon {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  margin: 0 auto var(--space-2);
  border-radius: 50%;
  background: var(--accent-soft);
  color: var(--accent);
  font-size: 16px;
  font-weight: 600;
}
.sp__state-icon svg {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.sp__state-icon--error {
  background: var(--danger-soft);
  color: var(--danger);
}
.sp__state strong {
  display: block;
  margin-bottom: 6px;
  color: var(--text);
  font-size: 13.5px;
  font-weight: 600;
}
.sp__state p {
  margin: 0 auto var(--space-3);
  max-width: 420px;
}
.sp__skeleton {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3) 0;
}
.sp__skeleton-line,
.sp__skeleton-block {
  border-radius: var(--radius-micro);
  background: linear-gradient(90deg, var(--border) 25%, var(--border-strong) 50%, var(--border) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.5s infinite;
}
.sp__skeleton-line {
  height: 12px;
}
.sp__skeleton-block {
  height: 64px;
  border-radius: var(--radius-medium);
}
@keyframes shimmer {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -200% 0;
  }
}
.sp__stale {
  margin-bottom: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--warn);
  border-radius: var(--radius-medium);
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 12px;
}
.sp__stale button {
  margin-left: 6px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-decoration: underline;
  cursor: pointer;
}
.sp__overview {
  margin: 0 0 var(--space-4);
  padding: var(--space-3);
  border: 1px solid var(--border);
  border-left: 3px solid var(--accent);
  border-radius: var(--radius-medium);
  background: var(--surface-2);
  color: var(--text-2);
  font-size: var(--text-small);
  line-height: 1.55;
  text-wrap: pretty;
}
.sp__topic {
  margin-bottom: var(--space-4);
  animation: sp-in var(--duration-base) var(--ease-out) both;
}
.sp__topic h4 {
  margin: 0 0 6px;
  color: var(--text-3);
  font-size: var(--text-caption);
  font-weight: 650;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.sp__topic ul {
  margin: 0;
  padding: 0;
  list-style: none;
}
.sp__topic li {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: 6px 0;
  border-bottom: 1px solid var(--border);
  animation: sp-in var(--duration-base) var(--ease-out) both;
}
.sp__stamp {
  position: relative;
  flex: none;
  padding: 2px 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-micro);
  background: var(--accent-soft);
  color: var(--accent);
  font: inherit;
  font-size: var(--text-caption);
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.sp__stamp::after {
  content: '';
  position: absolute;
  inset: -6px -4px;
}
.sp__stamp:hover {
  background: var(--accent);
  color: var(--accent-text);
}
.sp__point {
  flex: 1;
  min-width: 0;
  text-wrap: pretty;
}
.sp__save {
  position: relative;
  flex: none;
  padding: 2px 7px;
  border: 1px solid var(--border);
  border-radius: var(--radius-micro);
  background: transparent;
  color: var(--text-3);
  font: inherit;
  font-size: var(--text-caption);
  cursor: pointer;
}
.sp__save::after {
  content: '';
  position: absolute;
  inset: -6px -4px;
}
.sp__save:hover {
  color: var(--text);
  border-color: var(--border-strong);
}
.sp__footer {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-4);
}
.sp__btn {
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
.sp__btn:hover {
  background: var(--accent-strong);
}
.sp__btn--ghost {
  border-color: var(--border-strong);
  background: transparent;
  color: var(--text-2);
}
.sp__btn--ghost:hover {
  background: var(--hover);
  color: var(--text);
}
.sp__note {
  margin: var(--space-3) 0 0;
  color: var(--text-3);
  font-size: var(--text-caption);
}
@keyframes sp-in {
  from {
    opacity: 0;
    transform: translateY(3px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
</style>
