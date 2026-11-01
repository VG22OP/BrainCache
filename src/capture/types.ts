import type { CaptureKind, CaptureMode, ID, Locator, Source } from '../knowledge/models'

/**
 * Implemented by each source viewer (PDF now; video/web later). Notes Mode
 * and the capture engine only talk to this interface, never to PDF.js.
 */
export interface CaptureAdapter<P = unknown> {
  objectId: ID
  source: () => Source | undefined
  /** Create a canvas note card for this capture (YouTube). */
  noteCard?: boolean
  /** Caret position under a screen point, or null if there's no text there. */
  hitTest(clientX: number, clientY: number): P | null
  /** Exact text and provenance between two positions (in any order). */
  resolve(a: P, b: P): Promise<ResolvedSelection | null>
}

export interface ResolvedSelection {
  text: string
  /** Raw source text behind a cleaned excerpt or AI key point. */
  originalText?: string
  captureKind?: CaptureKind
  captureMode?: CaptureMode
  locator: Locator
}
