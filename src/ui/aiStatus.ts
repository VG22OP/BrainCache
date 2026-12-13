import { ref } from 'vue'

/**
 * What the local server says about the AI keys (masked; no secrets), so
 * panels can explain why automatic transcripts can't run and link to the fix.
 */
export interface AiStatus {
  gemini: { configured: boolean; keyLooksValid: boolean | null }
  text: { configured: boolean; provider: string }
}

const status = ref<AiStatus | null>(null)
let inflight: Promise<void> | null = null

export function refreshAiStatus() {
  inflight = fetch('/api/ai/settings')
    .then((r) => (r.ok ? r.json() : null))
    .then((b) => {
      if (b) status.value = b as AiStatus
    })
    .catch(() => {})
    .finally(() => (inflight = null))
  return inflight
}

export function useAiStatus() {
  if (!status.value && !inflight) void refreshAiStatus()
  return status
}

/** Ask the app to open Settings on the AI keys tab. */
export function openAiSettings() {
  window.dispatchEvent(new CustomEvent('bc:open-settings', { detail: 'ai' }))
}
