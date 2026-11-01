import Dexie, { type Table } from 'dexie'
import type {
  Canvas,
  CanvasObject,
  Capture,
  KnowledgeContent,
  KnowledgePage,
  ProviderConnection,
  Source,
  StoredFile,
  SyncRecord,
  YouTubeSummary,
  YouTubeTranscript,
} from './models'

class BrainCacheDB extends Dexie {
  canvases!: Table<Canvas, string>
  objects!: Table<CanvasObject, string>
  sources!: Table<Source, string>
  files!: Table<StoredFile, string>
  captures!: Table<Capture, string>
  syncRecords!: Table<SyncRecord, string>
  connections!: Table<ProviderConnection, string>
  knowledgePages!: Table<KnowledgePage, string>
  knowledgeContent!: Table<KnowledgeContent, string>
  youtubeTranscripts!: Table<YouTubeTranscript, string>
  youtubeSummaries!: Table<YouTubeSummary, string>

  constructor() {
    super('braincache')
    this.version(1).stores({
      canvases: 'id',
      objects: 'id, canvasId',
      sources: 'id, fingerprint',
      files: 'id',
      captures: 'id, sourceId, canvasId, createdAt',
      syncRecords: 'id, captureId, providerId, status, nextAttemptAt',
      connections: 'providerId',
    })
    // v2: local cache of the Knowledge Library (sidebar tree + opened pages).
    this.version(2).stores({
      knowledgePages: 'id, libraryId, parentId, [libraryId+parentId], editedAt',
      knowledgeContent: 'pageId, openedAt',
    })
    // v3: YouTube sources are identified by their video id.
    this.version(3).stores({
      sources: 'id, fingerprint, videoId',
    })
    // v4: cached transcripts and generated video summaries.
    this.version(4).stores({
      youtubeTranscripts: 'videoId, fetchedAt',
      youtubeSummaries: 'videoId, createdAt',
    })
  }
}

export const db = new BrainCacheDB()
