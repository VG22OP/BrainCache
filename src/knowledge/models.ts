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

export type CanvasObjectType = 'pdf' | 'youtube' | 'note'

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
export type YouTubeObject = CanvasObjectBase<'youtube', { sourceId: ID }>
export type NoteObject = CanvasObjectBase<'note', { captureId?: ID; text?: string }>
export type CanvasObject = PdfObject | YouTubeObject | NoteObject

// ---------- Sources ----------

export type SourceType = 'pdf' | 'youtube'

interface SourceBase {
  id: ID
  type: SourceType
  name: string
  createdAt: number
  /** Default Knowledge Page this source's captures go to (KnowledgePage.id). */
  knowledgePageId?: ID
}

export interface PdfSource extends SourceBase {
  type: 'pdf'
  fileId: ID // key into the `files` table
  fingerprint: string
  pageCount: number
  lastPage: number
}

export interface YouTubeSource extends SourceBase {
  type: 'youtube'
  videoId: string
  url: string
  title?: string
  channelName?: string
  thumbnailUrl?: string
  duration?: number
  /** VideosOP Content Type; defaults to Video when synced. */
  contentType?: 'Video' | 'Podcast' | 'Interview' | 'Talk' | 'Lecture' | 'Tutorial' | 'Other'
  updatedAt: number
}

export type Source = PdfSource | YouTubeSource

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
export interface PdfLocator {
  kind: 'pdf'
  page: number // 1-based page of the selection start
  endPage: number
  start: { page: number; item: number; offset: number }
  end: { page: number; item: number; offset: number }
  rects: { page: number; rect: NormRect }[]
}

export interface YouTubeLocator {
  kind: 'youtube'
  videoId: string
  /** Seconds into the video where the captured passage starts. */
  startTime: number
  /** Seconds where it ends, when known. */
  endTime?: number
  /** Character offsets in the concatenated transcript. */
  transcriptStartOffset?: number
  transcriptEndOffset?: number
  /** Transcript segment indices, for restoring the exact range. */
  startSegment?: number
  endSegment?: number
  /** Stable ids of the transcript segments behind this capture. */
  segmentIds?: string[]
  /** Imported transcript had no timestamps; startTime is not meaningful. */
  untimed?: boolean
  /** Passage of an AI-generated (Gemini) transcript, not verbatim captions. */
  aiTranscript?: boolean
}

export type Locator = PdfLocator | YouTubeLocator
// later: | { kind: 'web'; url: string; selector: string }

export type CaptureKind = 'transcript_excerpt' | 'ai_key_point' | 'ai_summary' | 'moment'

/** How the user saved a YouTube capture. */
export type CaptureMode = 'moment' | 'selection'

/**
 * Turning a stored moment's time window into the point made there. A capture
 * with this still pending/running is not synced; the moment queue enqueues it
 * once processing settles (done, or failed and kept as a bookmark).
 */
export interface MomentProcessing {
  status: 'pending' | 'running' | 'done' | 'failed'
  attempts: number
  nextAttemptAt: number
  /** Where the point came from: the transcript window, or Gemini watching the clip. */
  via?: 'transcript' | 'video'
  /** Last error, shown in the Saved tab. */
  error?: string
  updatedAt: number
}

export interface Capture {
  id: ID
  type: 'capture'
  text: string
  /** Raw source text behind a cleaned excerpt or an AI key point. */
  originalText?: string
  /** What kind of knowledge this is; absent on older captures = transcript excerpt. */
  captureKind?: CaptureKind
  /** One-tap moment or a precise selection. */
  captureMode?: CaptureMode
  /** A moment saved without a transcript passage. */
  transcriptUnavailable?: boolean
  /** Store moment: processing of its time window (see MomentProcessing). */
  processing?: MomentProcessing
  sourceId: ID
  sourceType: SourceType
  sourceName: string
  locator: Locator
  canvasId: ID
  /** Note card showing this capture on the canvas, if there is one. */
  canvasObjectId?: ID
  /** Knowledge Page the capture belongs to (KnowledgePage.id), once known. */
  knowledgePageId?: ID
  createdAt: number
}

// ---------- Topics ----------

/** A user-defined subject that captures can be filed under. */
export interface Topic {
  id: ID
  name: string
  description?: string
  createdAt: number
  updatedAt: number
}

/** Many-to-many link between a topic and a capture. */
export interface CaptureTopic {
  /** `${topicId}:${captureId}`, so assigning the same pair twice is idempotent. */
  id: string
  topicId: ID
  captureId: ID
  createdAt: number
}

// ---------- Personal thoughts ----------

export type ThoughtVersionKind = 'initial' | 'edit' | 'reflection'

/** A user's own note about a topic, capture or source. */
export interface PersonalThought {
  id: ID
  /** The current text; every earlier text stays in ThoughtVersion. */
  text: string
  topicId?: ID
  captureId?: ID
  sourceId?: ID
  createdAt: number
  updatedAt: number
  /** Number of the current version. */
  version: number
}

/** An immutable snapshot of a thought. Versions are never deleted. */
export interface ThoughtVersion {
  /** `${thoughtId}:${version}` */
  id: string
  thoughtId: ID
  version: number
  text: string
  kind: ThoughtVersionKind
  createdAt: number
}

// ---------- YouTube transcripts and video intelligence ----------

export interface TranscriptSegment {
  /** Stable within a transcript; used to map cleaned text back to the source. */
  id: string
  /** Seconds from the start of the video. */
  start: number
  /** Seconds; 0 when the provider does not report a duration. */
  duration: number
  text: string
  speaker?: string
}

export interface TranscriptTrack {
  languageCode: string
  name?: string
  kind: 'manual' | 'asr'
  isDefault?: boolean
}

export type TranscriptStatus =
  | 'ok'
  | 'no_captions'
  | 'blocked'
  | 'download_failed'
  | 'empty'
  | 'unsupported_format'
  | 'parse_failed'

export interface YouTubeTranscript {
  videoId: string
  title?: string
  channelName?: string
  thumbnailUrl?: string
  duration?: number
  language?: string
  segments: TranscriptSegment[]
  status: TranscriptStatus
  /** Actionable explanation when status is not `ok`. */
  error?: string
  tracks: TranscriptTrack[]
  /** Where this transcript came from; `ai` = generated by Gemini, not verbatim captions. */
  source: 'youtube' | 'proxy' | 'manual' | 'ai'
  fetchedAt: number
  /** Hash of the segment text, so summaries can be marked stale. */
  hash: string
  /** Imported transcript had no timestamps. */
  untimed?: boolean
}

/** A readable paragraph built from raw segments, with exact provenance. */
export interface CleanParagraph {
  id: string
  text: string
  startTime: number
  endTime: number
  segmentIds: string[]
  speaker?: string
  /** Character ranges of each source segment inside `text`. */
  ranges: { segmentId: string; start: number; end: number }[]
}

export interface YouTubeSummaryKeyPoint {
  id: string
  text: string
  startTime: number
  endTime?: number
  segmentIds: string[]
}

export interface YouTubeSummaryTopic {
  id: string
  title: string
  keyPoints: YouTubeSummaryKeyPoint[]
}

export interface YouTubeSummary {
  videoId: string
  overview: string
  topics: YouTubeSummaryTopic[]
  /** Transcript hash this summary was generated from. Empty for video analysis. */
  transcriptHash: string
  /** Whether the analysis came from the video itself, its transcript, or extraction. */
  analysisSource?: 'gemini' | 'transcript' | 'extractive'
  /** Bumped when the extractive algorithm changes, so old caches regenerate. */
  schemaVersion?: number
  provider: string
  model?: string
  createdAt: number
}

/** Structured result of the reflective agent. */
export interface ReflectionResult {
  relatedThoughtId?: ID
  relatedThoughtText?: string
  relatedCaptureId?: ID
  newInformation: string
  question: string
  note?: string
}

// ---------- Knowledge library (local cache of a provider's pages) ----------
// A projection of external knowledge: pages live in a provider (Notion), this
// is what we last saw, so the sidebar renders instantly and works offline.

export interface KnowledgePage {
  id: ID // `${providerId}:${externalId}`
  providerId: string
  externalId: string
  libraryId: string // provider library (e.g. Notion data source) it belongs to
  parentId: ID | null // KnowledgePage.id of its parent page, null at the top
  group: string | null // folder from the library's grouping property (top-level pages)
  title: string
  icon?: string // emoji, or an image URL
  url?: string
  /** Source this page holds captures for, when the provider records one. */
  linkedSourceId?: ID
  hasChildren?: boolean // undefined until its children were looked up
  childrenLoadedAt?: number
  /** Found inside another page (not a row of the library itself). */
  nested?: boolean
  editedAt: number
  syncedAt: number
}

export interface RichSpan {
  text: string
  bold?: boolean
  italic?: boolean
  strike?: boolean
  underline?: boolean
  code?: boolean
  href?: string
}

export type KnowledgeBlockType =
  | 'paragraph'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'bulleted'
  | 'numbered'
  | 'todo'
  | 'quote'
  | 'callout'
  | 'code'
  | 'divider'
  | 'toggle'
  | 'image'
  | 'childPage'
  | 'unsupported'

/** Provider-neutral, read-only block for the page reader. */
export interface KnowledgeBlock {
  id: string
  type: KnowledgeBlockType
  text?: RichSpan[]
  checked?: boolean
  language?: string
  icon?: string
  url?: string // image src, or link to the original block
  title?: string // child page title / unsupported block's type
  pageId?: string // child page external id
  hasChildren?: boolean
  children?: KnowledgeBlock[] // undefined + hasChildren = load on demand
}

export interface KnowledgeContent {
  pageId: ID // KnowledgePage.id
  libraryId?: string // library it was opened from (scopes the Recent list)
  // Kept here too: pages opened from a link may not be in the library tree.
  title: string
  icon?: string
  url?: string
  blocks: KnowledgeBlock[]
  editedAt: number // page's edit time when fetched; newer means refetch
  fetchedAt: number
  openedAt: number
}

export interface LibraryShape {
  /** Properties pages can be grouped into folders by. */
  groupCandidates: { name: string; type: string }[]
  /** Self-relation giving a true parent/child tree (Notion "Parent item"). */
  parentProp: string | null
}

/** Display + refresh state of the selected library, stored with the connection. */
export interface LibraryState {
  shape?: LibraryShape
  /** null = no folders; undefined = automatic. */
  groupProp?: string | null
  syncedAt?: number
  fullSyncedAt?: number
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
export interface NotionDestination {
  id: string
  title: string
  meta: Record<string, unknown>
  icon?: string
}

export interface ProviderConnection {
  providerId: string
  accountName: string
  /** The original destination, kept as the PDF/Books destination. */
  destination?: NotionDestination
  /** Per-source-type destinations; `destination` remains the PDF fallback. */
  destinations?: {
    pdf?: NotionDestination
    youtube?: NotionDestination
  }
  /** The destination doubles as the Knowledge Library shown in the sidebar. */
  library?: LibraryState
  /** Sidebar state per library (data source id); `library` is the older Books-only form. */
  libraries?: Record<string, LibraryState>
  cachedAt: number
}
