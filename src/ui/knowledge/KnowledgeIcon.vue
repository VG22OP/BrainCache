<script setup lang="ts">
import { computed, ref } from 'vue'

// An emoji, an image URL, or a neutral page/folder glyph.
const props = defineProps<{ icon?: string; kind?: 'page' | 'folder' | 'library' }>()
const broken = ref(false)
const isUrl = computed(() => !!props.icon && /^https?:\/\//.test(props.icon))
</script>

<template>
  <span class="kicon" aria-hidden="true">
    <img v-if="isUrl && !broken" :src="icon" alt="" loading="lazy" @error="broken = true" />
    <span v-else-if="icon && !isUrl" class="kicon__emoji">{{ icon }}</span>
    <svg v-else-if="kind === 'folder'" viewBox="0 0 16 16"><path d="M1.5 4.5a1 1 0 0 1 1-1h3.6l1.4 1.5h6a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1z" /></svg>
    <svg v-else-if="kind === 'library'" viewBox="0 0 16 16"><path d="M2.5 2.5h3v11h-3zM6.5 2.5h3v11h-3zM10.6 3l2.9-.8 2 10.6-2.9.8z" /></svg>
    <svg v-else viewBox="0 0 16 16"><path d="M3.5 1.5h6l3 3v10h-9z M9.5 1.5v3h3" /></svg>
  </span>
</template>

<style scoped>
.kicon {
  flex: none;
  display: inline-grid;
  place-items: center;
  width: 18px;
  height: 18px;
}
.kicon img {
  width: 16px;
  height: 16px;
  border-radius: 3px;
  object-fit: cover;
}
.kicon__emoji {
  font-size: 14px;
  line-height: 1;
}
.kicon svg {
  width: 15px;
  height: 15px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.2;
  stroke-linejoin: round;
  opacity: 0.75;
}
</style>
