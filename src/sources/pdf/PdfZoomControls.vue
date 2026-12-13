<script setup lang="ts">
defineProps<{
  percent: number
  canZoomIn: boolean
  canZoomOut: boolean
  fit: boolean
}>()

const emit = defineEmits<{
  'zoom-in': []
  'zoom-out': []
  reset: []
  'fit-width': []
  find: []
}>()
</script>

<template>
  <div class="zoom" role="toolbar" aria-label="PDF zoom">
    <button
      type="button"
      class="zoom__fit"
      title="Find in document (Ctrl+F)"
      aria-label="Find in document"
      @click="emit('find')"
    >
      Find
    </button>
    <span class="zoom__sep" aria-hidden="true" />
    <button
      type="button"
      class="zoom__btn"
      title="Zoom out (Ctrl −)"
      aria-label="Zoom out"
      :disabled="!canZoomOut"
      @click="emit('zoom-out')"
    >
      −
    </button>
    <button
      type="button"
      class="zoom__pct"
      title="Reset to 100% (Ctrl 0)"
      aria-label="Reset zoom to 100%"
      @click="emit('reset')"
    >
      {{ percent }}%
    </button>
    <button
      type="button"
      class="zoom__btn"
      title="Zoom in (Ctrl +)"
      aria-label="Zoom in"
      :disabled="!canZoomIn"
      @click="emit('zoom-in')"
    >
      +
    </button>
    <span class="zoom__sep" aria-hidden="true" />
    <button
      type="button"
      class="zoom__fit"
      :class="{ on: fit }"
      title="Fit page width"
      aria-label="Fit page width"
      :aria-pressed="fit"
      @click="emit('fit-width')"
    >
      Fit Width
    </button>
  </div>
</template>

<style scoped>
.zoom {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px;
  border-radius: 10px;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-lg);
  font-size: 13px;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
  user-select: none;
}
.zoom button {
  height: 30px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text);
  font: inherit;
  cursor: pointer;
}
.zoom button:hover:not(:disabled) {
  background: var(--hover);
}
.zoom button:active:not(:disabled) {
  background: var(--accent-soft);
}
.zoom button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.zoom button:disabled {
  color: var(--text-3);
  opacity: 0.45;
  cursor: default;
}
.zoom__btn {
  width: 32px;
  font-size: 20px;
  line-height: 1;
}
.zoom__pct {
  min-width: 52px;
  padding: 0 6px;
  font-variant-numeric: tabular-nums;
}
.zoom__sep {
  width: 1px;
  height: 18px;
  margin: 0 2px;
  background: var(--border);
}
.zoom__fit {
  padding: 0 8px;
  color: var(--text-2);
}
.zoom__fit.on {
  background: var(--accent-soft);
  color: var(--accent);
}
</style>
