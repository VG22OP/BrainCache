import Dexie, { type Table } from 'dexie'
import { databaseName } from '../account/session'
import type {
  Canvas,
  CanvasObject,
  Capture,
  CaptureTopic,
  KnowledgeContent,
  KnowledgePage,
  PersonalThought,
  ProviderConnection,
  Source,
  StoredFile,
  SyncRecord,
  ThoughtVersion,
  Topic,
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
  topics!: Table<Topic, string>
  captureTopics!: Table<CaptureTopic, string>
  personalThoughts!: Table<PersonalThought, string>
  thoughtVersions!: Table<ThoughtVersion, string>

  constructor() {
    super(databaseName())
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
    // v5: user-defined topics and their many-to-many links to captures.
    this.version(5).stores({
      topics: 'id, name, updatedAt',
      captureTopics: 'id, topicId, captureId, [topicId+captureId]',
    })
    // v6: personal thoughts and their immutable version history.
    this.version(6).stores({
      personalThoughts: 'id, topicId, captureId, sourceId, updatedAt',
      thoughtVersions: 'id, thoughtId, version, [thoughtId+version]',
    })
  }
}

export const db = new BrainCacheDB()
