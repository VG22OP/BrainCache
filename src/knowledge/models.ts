// Core domain models. These are the application's source of truth;
// external providers (Notion, later Obsidian, ...) only mirror them.

export type ID = string

export function newId(): ID {
  return crypto.randomUUID()
}

// ---------- Canvas ----------

export interface Camera {
  x: number // screen-space offset of world origin
  y: number
  zoom: number
}

export interface Canvas {
  id: ID
  name: string
  camera: Camera
  createdAt: number
  updatedAt: number
}

export type CanvasObjectType = 'pdf' | 'note'

interface CanvasObjectBase<T extends CanvasObjectType, D> {
  id: ID
  canvasId: ID
  type: T
  x: number // world units
  y: number
  w: number
  h: number
  z: number
  data: D
}

export type PdfObject = CanvasObjectBase<'pdf', { sourceId: ID }>
export type NoteObject = CanvasObjectBase<'note', { captureId?: ID; text?: string }>
export type CanvasObject = PdfObject | NoteObject

// ---------- Sources ----------

export type SourceType = 'pdf' // later: 'youtube' | 'web'

export interface Source {
  id: ID
  type: SourceType
  name: string
  fileId: ID // key into the `files` table
  fingerprint: string
  pageCount: number
  lastPage: number
  createdAt: number
}

export interface StoredFile {
  id: ID
  blob: Blob
  name: string
  size: number
}

// ---------- Captures ----------

/** Rect normalized to the page (0..1), independent of zoom and render scale. */
export interface NormRect {
  x: number
  y: number
  w: number
  h: number
}

/** Where in its source a capture came from. Tagged so new source kinds add a variant. */
export type Locator = {
  kind: 'pdf'
  page: number // 1-based page of the selection start
  endPage: number
  start: { page: number; item: number; offset: number }
  end: { page: number; item: number; offset: number }
  rects: { page: number; rect: NormRect }[]
}
// later: | { kind: 'youtube'; videoId: string; t: number } | { kind: 'web'; url: string; selector: string }

export interface Capture {
  id: ID
  type: 'capture'
  text: string
  sourceId: ID
  sourceType: SourceType
  sourceName: string
  locator: Locator
  canvasId: ID
  /** Note card showing this capture on the canvas, if there is one. */
  canvasObjectId?: ID
  createdAt: number
}

// ---------- External sync ----------

export type SyncStatus = 'pending' | 'syncing' | 'synced' | 'failed'

export interface SyncRecord {
  id: string // `${providerId}:${captureId}`
  captureId: ID
  providerId: string
  status: SyncStatus
  externalId?: string
  externalUrl?: string
  attempts: number
  nextAttemptAt: number
  lastError?: string
  updatedAt: number
}

/** Cached, non-secret connection metadata. Secrets stay on the local server. */
export interface ProviderConnection {
  providerId: string
  accountName: string
  destination?: {
    id: string
    title: string
    meta: Record<string, unknown> // provider-specific cached schema info
  }
  cachedAt: number
}
