<script setup lang="ts">
import type { Capture } from '../../knowledge/models'

defineProps<{
  captures: Capture[]
  videoId: string
  title: string
}>()
</script>

<template>
  <div class="rp" data-scrollable>
    <div class="rp__state">
      <span class="rp__icon" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="16" height="16">
          <path d="M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z" />
          <path d="M8 5.5v3.2M8 11h.01" />
        </svg>
      </span>
      <strong>Reflect</strong>
      <p>A space for examining your own thoughts and connecting new ideas with existing knowledge.</p>
      <p v-if="!captures.length" class="rp__hint">
        Capture something from this video first. Reflections connect your captures to your own thinking.
      </p>
      <p v-else class="rp__hint">
        {{ captures.length }} {{ captures.length === 1 ? 'capture' : 'captures' }} from this video are ready to reflect on.
      </p>
      <p class="rp__future">Coming in a future phase.</p>
    </div>
  </div>
</template>

<style scoped>
.rp {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-6) var(--space-4);
  color: var(--text-2);
  font-size: var(--text-small);
  line-height: 1.55;
  text-align: center;
}
.rp__state {
  max-width: 420px;
  margin: 0 auto;
}
.rp__icon {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  margin: 0 auto var(--space-2);
  border-radius: 50%;
  background: var(--accent-soft);
  color: var(--accent);
}
.rp__icon svg {
  fill: none;
  stroke: currentColor;
  stroke-width: 1.2;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.rp__state strong {
  display: block;
  margin-bottom: 6px;
  color: var(--text);
  font-size: 13.5px;
  font-weight: 600;
}
.rp__state p {
  margin: 0 auto var(--space-3);
}
.rp__hint {
  color: var(--text-3);
  font-size: var(--text-caption);
}
.rp__future {
  margin-top: var(--space-4) !important;
  padding-top: var(--space-3);
  border-top: 1px dashed var(--border);
  color: var(--text-3);
  font-size: var(--text-caption);
}
</style>
