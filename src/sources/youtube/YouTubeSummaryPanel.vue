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
</script>

<template>
  <div class="sp" data-scrollable>
    <div v-if="!hasTranscript" class="sp__state">
      <strong>No transcript yet</strong>
      <p>BrainCache summarizes the transcript, never the video's title or thumbnail. Add a transcript first.</p>
    </div>

    <div v-else-if="loading" class="sp__state">
      <strong>Reading the transcript…</strong>
      <p>This can take a moment for a long video.</p>
    </div>

    <div v-else-if="error" class="sp__state sp__state--error">
      <strong>Summary unavailable</strong>
      <p>{{ error }}</p>
      <button class="sp__btn" @click="emit('generate')">Try again</button>
    </div>

    <template v-else-if="summary">
      <div v-if="stale" class="sp__stale">
        The transcript changed since this summary was generated.
        <button @click="emit('generate')">Regenerate</button>
      </div>

      <p v-if="summary.overview" class="sp__overview">{{ summary.overview }}</p>

      <section v-for="topic in summary.topics" :key="topic.id" class="sp__topic">
        <h4>{{ topic.title }}</h4>
        <ul>
          <li v-for="kp in topic.keyPoints" :key="kp.id">
            <button class="sp__stamp" :title="`Seek to ${formatTime(kp.startTime)}`" @click="emit('seek', kp.startTime)">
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
      <p class="sp__note">AI-generated from the transcript. Not a verbatim quote.</p>
    </template>

    <div v-else class="sp__state">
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
  padding: 12px 14px 20px;
  color: var(--text);
  font-size: 13px;
  line-height: 1.5;
}
.sp__state {
  padding: 18px 8px;
  color: var(--text-2);
  text-align: center;
}
.sp__state strong {
  display: block;
  margin-bottom: 6px;
  color: var(--text);
  font-size: 13.5px;
}
.sp__state p {
  margin: 0 auto 12px;
  max-width: 420px;
}
.sp__state--error {
  color: var(--text-2);
}
.sp__btn {
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--accent);
  border-radius: 7px;
  background: var(--accent);
  color: var(--accent-text);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.sp__btn--ghost {
  border-color: var(--border-strong);
  background: transparent;
  color: var(--text-2);
}
.sp__stale {
  margin-bottom: 12px;
  padding: 8px 10px;
  border: 1px solid var(--warn);
  border-radius: 7px;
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
  margin: 0 0 16px;
  color: var(--text-2);
  font-size: 13px;
}
.sp__topic {
  margin-bottom: 16px;
}
.sp__topic h4 {
  margin: 0 0 6px;
  font-size: 12.5px;
  font-weight: 650;
  letter-spacing: 0.02em;
}
.sp__topic ul {
  margin: 0;
  padding: 0;
  list-style: none;
}
.sp__topic li {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 4px 0;
  border-bottom: 1px solid var(--border);
}
.sp__stamp {
  flex: none;
  padding: 1px 5px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: transparent;
  color: var(--accent);
  font: inherit;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
}
.sp__stamp:hover {
  background: var(--accent-soft);
}
.sp__point {
  flex: 1;
  min-width: 0;
}
.sp__save {
  flex: none;
  padding: 1px 7px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: transparent;
  color: var(--text-3);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}
.sp__save:hover {
  color: var(--text);
  border-color: var(--border-strong);
}
.sp__footer {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 18px;
}
.sp__note {
  margin: 10px 0 0;
  color: var(--text-3);
  font-size: 11px;
}
</style>
