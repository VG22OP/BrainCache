import type { Capture } from '../../knowledge/models'

export function captureTime(c: Capture): number {
  return c.locator.kind === 'youtube' ? c.locator.startTime : 0
}

/** User-saved moments and selections; AI suggestions stay out of this list. */
export function savedCaptures(captures: Capture[]): Capture[] {
  return captures
    .filter((c) => c.captureKind !== 'ai_key_point' && c.captureKind !== 'ai_summary')
    .sort((a, b) => captureTime(a) - captureTime(b))
}
