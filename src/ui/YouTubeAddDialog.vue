<script setup lang="ts">
import { ref } from 'vue'
import { parseYouTubeUrl } from '../sources/youtube/url'

const emit = defineEmits<{ close: []; add: [url: string] }>()
const url = ref('')
const error = ref<string | null>(null)

function submit() {
  const value = url.value.trim()
  if (!value) {
    error.value = 'Paste a YouTube URL.'
    return
  }
  if (!parseYouTubeUrl(value)) {
    error.value = 'That doesn’t look like a YouTube video URL.'
    return
  }
  emit('add', value)
  emit('close')
}
</script>

<template>
  <div class="yt-add" @pointerdown.stop>
    <form @submit.prevent="submit">
      <label for="yt-url">Add a YouTube video</label>
      <input
        id="yt-url"
        v-model="url"
        type="url"
        placeholder="https://youtube.com/watch?v=..."
        autocomplete="off"
        autofocus
        @keydown.esc.stop="emit('close')"
      />
      <p v-if="error" class="yt-add__error">{{ error }}</p>
      <div class="yt-add__actions">
        <button type="button" @click="emit('close')">Cancel</button>
        <button type="submit" class="primary">Add</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.yt-add {
  position: absolute;
  top: 60px;
  left: 50%;
  transform: translateX(-50%);
  width: 360px;
  max-width: calc(100vw - 24px);
  padding: 14px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  box-shadow: var(--shadow-lg);
  z-index: 40;
  font-size: 13px;
}
label {
  display: block;
  margin-bottom: 8px;
  font-weight: 600;
}
input {
  width: 100%;
  height: 32px;
  padding: 0 9px;
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 13px;
  outline: none;
}
input:focus {
  border-color: var(--accent);
}
.yt-add__error {
  margin: 8px 0 0;
  color: var(--danger);
  font-size: 12px;
}
.yt-add__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
}
button {
  height: 30px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
button:hover {
  background: var(--hover);
}
button.primary {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-text);
}
</style>
