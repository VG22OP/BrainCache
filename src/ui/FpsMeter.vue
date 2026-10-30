<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

// Dev instrument for measuring canvas smoothness: frames per second and the
// worst frame time over the last second.
const fps = ref(0)
const worst = ref(0)
let raf = 0
let last = 0
let windowStart = 0
let frames = 0
let worstInWindow = 0

function tick(t: number) {
  if (last) worstInWindow = Math.max(worstInWindow, t - last)
  last = t
  frames++
  if (t - windowStart >= 1000) {
    fps.value = Math.round((frames * 1000) / (t - windowStart))
    worst.value = Math.round(worstInWindow)
    frames = 0
    worstInWindow = 0
    windowStart = t
  }
  raf = requestAnimationFrame(tick)
}
onMounted(() => (raf = requestAnimationFrame(tick)))
onBeforeUnmount(() => cancelAnimationFrame(raf))
</script>

<template>
  <div class="fps" :class="{ bad: worst > 34 }">{{ fps }} fps · worst {{ worst }} ms</div>
</template>

<style scoped>
.fps {
  position: absolute;
  left: 12px;
  bottom: 12px;
  padding: 4px 8px;
  border-radius: 6px;
  background: rgb(0 0 0 / 0.72);
  color: #9be59b;
  font: 11px ui-monospace, monospace;
  pointer-events: none;
  z-index: 50;
}
.fps.bad {
  color: #ff9c8f;
}
</style>
