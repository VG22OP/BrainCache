import { defineStore } from 'pinia'
import { markRaw, ref, shallowReactive, shallowRef, toRaw } from 'vue'
import { db } from '../knowledge/db'
import {
  newId,
  type Camera,
  type Canvas,
  type CanvasObject,
  type Capture,
  type CaptureTopic,
  type ID,
  type NoteObject,
  type PdfObject,
  type PersonalThought,
  type Source,
  type ThoughtVersion,
  type ThoughtVersionKind,
  type Topic,
  type YouTubeObject,
  type YouTubeSource,
} from '../knowledge/models'
import { getObjectType } from '../canvas/registry'
import { syncService } from '../sync/syncService'

const DEFAULT_CANVAS_ID = 'default'

/**
 * Owns the canvas, its objects, sources and captures in memory and mirrors
 * every change to IndexedDB. Writes are applied to memory first (optimistic)
 * so the UI never waits on storage.
 */
export const useWorkspace = defineStore('workspace', () => {
  const canvas = ref<Canvas | null>(null)
  const objects = shallowReactive(new Map<ID, CanvasObject>())
  const sources = shallowReactive(new Map<ID, Source>())
  const captures = shallowReactive(new Map<ID, Capture>())
  const topics = shallowReactive(new Map<ID, Topic>())
  const captureTopics = shallowReactive(new Map<string, CaptureTopic>())
  const thoughts = shallowReactive(new Map<ID, PersonalThought>())
  const thoughtVersions = shallowReactive(new Map<string, ThoughtVersion>())
  const error = ref<string | null>(null)
  /** The window last clicked; Delete removes it. Not persisted. */
  const selectedId = ref<ID | null>(null)
  /** The window just removed, so the app can offer Undo. */
  const lastRemoved = shallowRef<CanvasObject | null>(null)
  let topZ = 0

  function select(id: ID | null) {
    selectedId.value = id
  }

  function reportError(message: string, e: unknown) {
    console.error(message, e)
    error.value = `${message}: ${e instanceof Error ? e.message : String(e)}`
  }

  function persist(p: Promise<unknown>, message: string) {
    p.catch((e) => reportError(message, e))
  }

  const ACTIVE_KEY = 'bc.activeCanvas'
  /** Every canvas, oldest first. Objects belong to one; sources, captures and topics are shared. */
  const canvases = ref<Canvas[]>([])

  function blankCanvas(id: ID, name: string): Canvas {
    const now = Date.now()
    return { id, name, camera: { x: 0, y: 0, zoom: 1 }, createdAt: now, updatedAt: now }
  }

  async function load() {
    let all = await db.canvases.toArray()
    if (!all.length) {
      const c = blankCanvas(DEFAULT_CANVAS_ID, 'My workspace')
      await db.canvases.put(c)
      all = [c]
    }
    canvases.value = all.sort((a, b) => a.createdAt - b.createdAt)
    let activeId: string | null = null
    try {
      activeId = localStorage.getItem(ACTIVE_KEY)
    } catch {}
    const c = canvases.value.find((x) => x.id === activeId) ?? canvases.value[0]
    const [objs, srcs, caps, tps, links, ths, vers] = await Promise.all([
      db.objects.where('canvasId').equals(c.id).toArray(),
      db.sources.toArray(),
      // Captures are knowledge, not layout: every canvas sees all of them.
      db.captures.toArray(),
      db.topics.toArray(),
      db.captureTopics.toArray(),
      db.personalThoughts.toArray(),
      db.thoughtVersions.toArray(),
    ])
    canvas.value = c
    setObjects(objs)
    for (const s of srcs) sources.set(s.id, s)
    for (const cap of caps) captures.set(cap.id, cap)
    for (const t of tps) topics.set(t.id, t)
    for (const link of links) captureTopics.set(link.id, link)
    for (const th of ths) thoughts.set(th.id, th)
    for (const v of vers) thoughtVersions.set(v.id, v)
  }

  function setObjects(objs: CanvasObject[]) {
    objects.clear()
    topZ = 0
    for (const o of objs) {
      objects.set(o.id, o)
      topZ = Math.max(topZ, o.z)
    }
    selectedId.value = null
    lastRemoved.value = null
  }

  function rememberActive(id: ID) {
    try {
      localStorage.setItem(ACTIVE_KEY, id)
    } catch {}
  }

  /** Show another canvas. Its windows load; the camera is restored by the app. */
  async function switchCanvas(id: ID) {
    if (canvas.value?.id === id) return
    const c = canvases.value.find((x) => x.id === id)
    if (!c) return
    flushCamera()
    const objs = await db.objects.where('canvasId').equals(id).toArray()
    canvas.value = c
    setObjects(objs)
    rememberActive(id)
  }

  async function createCanvas(name: string) {
    const c = blankCanvas(newId(), name.trim() || 'Untitled canvas')
    canvases.value = [...canvases.value, c]
    await db.canvases.put(c).catch((e) => reportError('Could not create canvas', e))
    await switchCanvas(c.id)
    return c
  }

  function renameCanvas(id: ID, name: string) {
    const trimmed = name.trim()
    const c = canvases.value.find((x) => x.id === id)
    if (!c || !trimmed || trimmed === c.name) return
    const n: Canvas = { ...toRaw(c), name: trimmed, updatedAt: Date.now() }
    canvases.value = canvases.value.map((x) => (x.id === id ? n : x))
    if (canvas.value?.id === id) canvas.value = { ...n, camera: canvas.value.camera }
    persist(db.canvases.update(id, { name: trimmed, updatedAt: n.updatedAt }), 'Could not rename canvas')
  }

  /**
   * Delete a canvas and its windows. Sources, captures (highlights, notes,
   * Notion copies) and topics are kept; note cards just lose their place.
   */
  async function deleteCanvas(id: ID) {
    if (canvases.value.length <= 1) return
    if (canvas.value?.id === id) {
      const next = canvases.value.find((x) => x.id !== id)!
      await switchCanvas(next.id)
    }
    canvases.value = canvases.value.filter((x) => x.id !== id)
    const removed = await db.objects.where('canvasId').equals(id).toArray()
    const ids = new Set(removed.map((o) => o.id))
    const detached: Capture[] = []
    for (const cap of captures.values()) {
      if (cap.canvasObjectId && ids.has(cap.canvasObjectId)) {
        const d = { ...cap, canvasObjectId: undefined }
        captures.set(d.id, d)
        detached.push(d)
      }
    }
    await db
      .transaction('rw', db.canvases, db.objects, db.captures, async () => {
        await db.objects.bulkDelete([...ids])
        if (detached.length) await db.captures.bulkPut(detached)
        await db.canvases.delete(id)
      })
      .catch((e) => reportError('Could not delete canvas', e))
  }

  /** Another canvas that has a window for this source, if any. */
  async function findSourceCanvas(sourceId: ID): Promise<ID | undefined> {
    const current = canvas.value?.id
    const hit = await db.objects
      .filter((o) => o.canvasId !== current && (o.type === 'pdf' || o.type === 'youtube') && o.data.sourceId === sourceId)
      .first()
    return hit?.canvasId
  }

  async function objectCount(id: ID) {
    return canvas.value?.id === id ? objects.size : db.objects.where('canvasId').equals(id).count()
  }

  // Objects are replaced (not mutated) so shallowReactive consumers re-render.
  function putObject(o: CanvasObject) {
    objects.set(o.id, o)
    persist(db.objects.put(o), 'Could not save object')
  }

  function updateObject(id: ID, patch: Partial<Pick<CanvasObject, 'x' | 'y' | 'w' | 'h' | 'z'>>) {
    const o = objects.get(id)
    if (!o) return
    putObject({ ...o, ...patch } as CanvasObject)
  }

  function updateObjects(patches: { id: ID; x: number; y: number }[]) {
    const next: CanvasObject[] = []
    for (const p of patches) {
      const o = objects.get(p.id)
      if (!o) continue
      const n = { ...o, x: p.x, y: p.y } as CanvasObject
      objects.set(n.id, n)
      next.push(n)
    }
    persist(db.objects.bulkPut(next), 'Could not save layout')
  }

  function bringToFront(id: ID) {
    const o = objects.get(id)
    if (!o || o.z === topZ) return
    updateObject(id, { z: ++topZ })
  }

  let cameraTimer: number | undefined
  function saveCamera(cam: Camera) {
    if (!canvas.value) return
    // Plain object: IndexedDB can't clone Vue's reactive proxies.
    const snapshot: Canvas = { ...toRaw(canvas.value), camera: { x: cam.x, y: cam.y, zoom: cam.zoom }, updatedAt: Date.now() }
    canvas.value = snapshot
    pendingCamera = snapshot
    clearTimeout(cameraTimer)
    cameraTimer = window.setTimeout(flushCamera, 400)
  }
  let pendingCamera: Canvas | null = null
  function flushCamera() {
    clearTimeout(cameraTimer)
    const snap = pendingCamera
    pendingCamera = null
    if (!snap) return
    canvases.value = canvases.value.map((x) => (x.id === snap.id ? { ...x, camera: snap.camera } : x))
    persist(db.canvases.update(snap.id, { camera: snap.camera, updatedAt: snap.updatedAt }), 'Could not save view')
  }

  /** Add a canvas window for a PDF source that is already stored locally. */
  function addPdfObject(sourceId: ID, at: { x: number; y: number }) {
    const source = sources.get(sourceId)
    if (!source || source.type !== 'pdf') return null
    const size = getObjectType('pdf').defaultSize
    const obj: PdfObject = {
      id: newId(),
      canvasId: canvas.value!.id,
      type: 'pdf',
      x: at.x,
      y: at.y,
      w: size.w,
      h: size.h,
      z: ++topZ,
      data: { sourceId },
    }
    putObject(obj)
    return obj
  }

  async function addPdf(file: File, at: { x: number; y: number }, fingerprint: string, pageCount: number) {
    // Same book opened twice keeps one identity (and its captures).
    let source = (await db.sources.where('fingerprint').equals(fingerprint).first()) ?? null
    if (source && source.type !== 'pdf') source = null
    if (!source) {
      const fileId = newId()
      source = {
        id: newId(),
        type: 'pdf',
        name: file.name.replace(/\.pdf$/i, ''),
        fileId,
        fingerprint,
        pageCount,
        lastPage: 1,
        createdAt: Date.now(),
      }
      await db.transaction('rw', db.files, db.sources, async () => {
        await db.files.put({ id: fileId, blob: file, name: file.name, size: file.size })
        await db.sources.put(source!)
      })
    }
    sources.set(source.id, source)
    const obj = addPdfObject(source.id, at)
    if (!obj) throw new Error('Could not add the PDF')
    return obj
  }

  /** Add a canvas window for a YouTube source that is already stored locally. */
  function addYouTubeObject(sourceId: ID, at: { x: number; y: number }) {
    const source = sources.get(sourceId)
    if (!source || source.type !== 'youtube') return null
    const size = getObjectType('youtube').defaultSize
    const obj: YouTubeObject = {
      id: newId(),
      canvasId: canvas.value!.id,
      type: 'youtube',
      x: at.x,
      y: at.y,
      w: size.w,
      h: size.h,
      z: ++topZ,
      data: { sourceId },
    }
    putObject(obj)
    return obj
  }

  /** Reuse a YouTube source by video id, or create it, then add a canvas window. */
  async function addYouTube(videoId: string, url: string, at: { x: number; y: number }) {
    let source = [...sources.values()].find((s): s is YouTubeSource => s.type === 'youtube' && s.videoId === videoId)
    if (!source) {
      const stored = await db.sources.where('videoId').equals(videoId).first()
      if (stored?.type === 'youtube') source = stored
    }
    if (!source) {
      source = {
        id: newId(),
        type: 'youtube',
        name: videoId,
        videoId,
        url,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      persist(db.sources.put(source), 'Could not save the video')
    }
    sources.set(source.id, source)
    return addYouTubeObject(source.id, at)
  }

  /** Fill in title/channel/duration once the transcript provider has them. */
  function updateYouTubeMeta(
    sourceId: ID,
    meta: { title?: string; channelName?: string; thumbnailUrl?: string; duration?: number },
  ) {
    const s = sources.get(sourceId)
    if (!s || s.type !== 'youtube') return
    const next: YouTubeSource = {
      ...s,
      name: meta.title ?? s.name,
      title: meta.title ?? s.title,
      channelName: meta.channelName ?? s.channelName,
      thumbnailUrl: meta.thumbnailUrl ?? s.thumbnailUrl,
      duration: meta.duration ?? s.duration,
      updatedAt: Date.now(),
    }
    sources.set(sourceId, next)
    persist(db.sources.put(next), 'Could not save video details')
  }

  function setNoteCapture(noteId: ID, captureId: ID) {
    const o = objects.get(noteId)
    if (o?.type !== 'note') return
    putObject({ ...o, data: { ...o.data, captureId } })
  }

  function setCaptureCanvasObject(captureId: ID, canvasObjectId: ID) {
    const c = captures.get(captureId)
    if (!c) return
    const next = { ...c, canvasObjectId }
    captures.set(captureId, next)
    persist(db.captures.put(next), 'Could not link the note card')
  }

  function addNote(at: { x: number; y: number }, text = '') {
    const size = getObjectType('note').defaultSize
    const obj: NoteObject = {
      id: newId(),
      canvasId: canvas.value!.id,
      type: 'note',
      x: at.x,
      y: at.y,
      w: size.w,
      h: size.h,
      z: ++topZ,
      data: { text },
    }
    putObject(obj)
    return obj
  }

  function updateNoteText(id: ID, text: string) {
    const o = objects.get(id)
    if (o?.type !== 'note') return
    putObject({ ...o, data: { ...o.data, text } })
  }

  /** Called by the capture engine: memory first, then the DB. */
  function addCapture(capture: Capture) {
    captures.set(capture.id, capture)
    return db.captures.put(capture)
  }

  function rollbackCapture(captureId: ID) {
    captures.delete(captureId)
  }

  /**
   * Delete a capture everywhere: its highlight, its note card if one exists,
   * the local database row, and the external copy when it was already synced.
   */
  async function deleteCapture(captureId: ID) {
    const capture = captures.get(captureId)
    if (!capture) return
    captures.delete(captureId)
    if (capture.canvasObjectId) {
      objects.delete(capture.canvasObjectId)
      persist(db.objects.delete(capture.canvasObjectId), 'Could not delete note card')
    }
    const warning = await syncService.removeCapture(captureId).catch((e) => {
      reportError('Could not remove the synced copy', e)
      return null
    })
    await db.captures.delete(captureId).catch((e) => reportError('Could not delete capture', e))
    if (warning) error.value = warning
  }

  /**
   * Removes an object from the canvas. A capture's note card is only a view of
   * the capture, so the capture itself (highlight, Notion copy) is kept.
   */
  function removeObject(id: ID) {
    const o = objects.get(id)
    if (!o) return
    objects.delete(id)
    if (selectedId.value === id) selectedId.value = null
    lastRemoved.value = o
    const capture = o.type === 'note' && o.data.captureId ? captures.get(o.data.captureId) : undefined
    const detached = capture ? { ...capture, canvasObjectId: undefined } : undefined
    if (detached) captures.set(detached.id, detached)
    persist(
      db.transaction('rw', db.objects, db.captures, async () => {
        await db.objects.delete(id)
        if (detached) await db.captures.put(detached)
      }),
      'Could not delete object',
    )
  }

  /** Undo for removeObject: put the window back and re-link its capture. */
  function restoreObject(removed: CanvasObject) {
    // Plain object: a reactive proxy can't be stored in IndexedDB.
    const o = structuredClone(toRaw(removed))
    if (lastRemoved.value?.id === o.id) lastRemoved.value = null
    if (objects.has(o.id)) return
    objects.set(o.id, o)
    topZ = Math.max(topZ, o.z)
    const capture = o.type === 'note' && o.data.captureId ? captures.get(o.data.captureId) : undefined
    const relinked = capture && !capture.canvasObjectId ? { ...capture, canvasObjectId: o.id } : undefined
    if (relinked) captures.set(relinked.id, relinked)
    persist(
      db.transaction('rw', db.objects, db.captures, async () => {
        await db.objects.put(o)
        if (relinked) await db.captures.put(relinked)
      }),
      'Could not restore object',
    )
  }

  function setSourceLastPage(sourceId: ID, page: number) {
    const s = sources.get(sourceId)
    if (!s || s.type !== 'pdf' || s.lastPage === page) return
    const n = { ...s, lastPage: page }
    sources.set(sourceId, n)
    persist(db.sources.put(n), 'Could not save page')
  }

  /** Default Knowledge Page for a source's captures; undefined = the source's own page. */
  function setSourceKnowledgePage(sourceId: ID, knowledgePageId: ID | undefined) {
    const s = sources.get(sourceId)
    if (!s || s.knowledgePageId === knowledgePageId) return
    sources.set(sourceId, { ...s, knowledgePageId })
    persist(db.sources.update(sourceId, { knowledgePageId }), 'Could not save the capture destination')
  }

  function setCaptureKnowledgePage(captureId: ID, knowledgePageId: ID) {
    const c = captures.get(captureId)
    if (!c || c.knowledgePageId === knowledgePageId) return
    captures.set(captureId, { ...c, knowledgePageId })
    persist(db.captures.update(captureId, { knowledgePageId }), 'Could not link the capture')
  }

  /** Replace fields of a capture (memory first, then IndexedDB). Returns the new capture. */
  function patchCapture(captureId: ID, patch: Partial<Capture>): Capture | null {
    const c = captures.get(captureId)
    if (!c) return null
    // Plain copy: IndexedDB can't clone reactive proxies.
    const updated = JSON.parse(JSON.stringify({ ...c, ...patch })) as Capture
    captures.set(captureId, updated)
    persist(db.captures.put(updated), 'Could not save the capture')
    return updated
  }

  /** Edit a saved moment or selection; the caller re-syncs it to Notion. */
  function updateCaptureText(captureId: ID, text: string): Capture | null {
    const c = captures.get(captureId)
    const next = text.trim()
    if (!c || !next || c.text === next) return null
    const updated: Capture = { ...c, text: next }
    captures.set(captureId, updated)
    persist(db.captures.put(updated), 'Could not save the capture')
    return updated
  }

  // ---------- Topics ----------
  // Topics are a local, many-to-many view over captures. Deleting a topic
  // removes its links only; the captures themselves are never touched.

  function createTopic(name: string, description?: string): Topic | null {
    const trimmed = name.trim()
    if (!trimmed) return null
    const now = Date.now()
    const topic: Topic = {
      id: newId(),
      name: trimmed,
      ...(description?.trim() ? { description: description.trim() } : {}),
      createdAt: now,
      updatedAt: now,
    }
    topics.set(topic.id, topic)
    persist(db.topics.put(topic), 'Could not save the topic')
    return topic
  }

  function updateTopic(id: ID, patch: { name?: string; description?: string }) {
    const t = topics.get(id)
    if (!t) return
    const name = patch.name?.trim()
    if (patch.name !== undefined && !name) return
    const next: Topic = {
      ...t,
      ...(name ? { name } : {}),
      ...(patch.description !== undefined ? { description: patch.description.trim() || undefined } : {}),
      updatedAt: Date.now(),
    }
    topics.set(id, next)
    persist(db.topics.put(next), 'Could not save the topic')
  }

  function renameTopic(id: ID, name: string) {
    updateTopic(id, { name })
  }

  async function deleteTopic(id: ID) {
    if (!topics.has(id)) return
    topics.delete(id)
    for (const link of [...captureTopics.values()]) {
      if (link.topicId === id) captureTopics.delete(link.id)
    }
    await db
      .transaction('rw', db.topics, db.captureTopics, async () => {
        await db.topics.delete(id)
        await db.captureTopics.where('topicId').equals(id).delete()
      })
      .catch((e) => reportError('Could not delete the topic', e))
  }

  function assignCaptureToTopic(captureId: ID, topicId: ID) {
    if (!captures.has(captureId) || !topics.has(topicId)) return
    const id = `${topicId}:${captureId}`
    if (captureTopics.has(id)) return
    const link: CaptureTopic = { id, topicId, captureId, createdAt: Date.now() }
    captureTopics.set(id, link)
    persist(db.captureTopics.put(link), 'Could not file the capture')
  }

  function unassignCaptureFromTopic(captureId: ID, topicId: ID) {
    const id = `${topicId}:${captureId}`
    if (!captureTopics.has(id)) return
    captureTopics.delete(id)
    persist(db.captureTopics.delete(id), 'Could not unfile the capture')
  }

  /** Replace a capture's topics in one call (used by the assignment picker). */
  function setCaptureTopics(captureId: ID, topicIds: ID[]) {
    const wanted = new Set(topicIds)
    for (const link of [...captureTopics.values()]) {
      if (link.captureId === captureId && !wanted.has(link.topicId)) {
        unassignCaptureFromTopic(captureId, link.topicId)
      }
    }
    for (const topicId of wanted) assignCaptureToTopic(captureId, topicId)
  }

  function topicsForCapture(captureId: ID): Topic[] {
    return [...captureTopics.values()]
      .filter((l) => l.captureId === captureId)
      .map((l) => topics.get(l.topicId))
      .filter((t): t is Topic => !!t)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
  }

  function capturesForTopic(topicId: ID): Capture[] {
    return [...captureTopics.values()]
      .filter((l) => l.topicId === topicId)
      .map((l) => captures.get(l.captureId))
      .filter((c): c is Capture => !!c)
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Distinct sources behind a topic's captures. */
  function sourcesForTopic(topicId: ID): Source[] {
    const ids = new Set(capturesForTopic(topicId).map((c) => c.sourceId))
    return [...ids].map((id) => sources.get(id)).filter((s): s is Source => !!s)
  }

  // ---------- Personal thoughts ----------
  // Every edit writes a new immutable ThoughtVersion. Versions are never
  // deleted, so the original wording always survives.

  function createThought(input: {
    text: string
    topicId?: ID
    captureId?: ID
    sourceId?: ID
    kind?: ThoughtVersionKind
  }): PersonalThought | null {
    const text = input.text.trim()
    if (!text) return null
    const now = Date.now()
    const thought: PersonalThought = {
      id: newId(),
      text,
      ...(input.topicId ? { topicId: input.topicId } : {}),
      ...(input.captureId ? { captureId: input.captureId } : {}),
      ...(input.sourceId ? { sourceId: input.sourceId } : {}),
      createdAt: now,
      updatedAt: now,
      version: 1,
    }
    const version: ThoughtVersion = {
      id: `${thought.id}:1`,
      thoughtId: thought.id,
      version: 1,
      text,
      kind: input.kind ?? 'initial',
      createdAt: now,
    }
    thoughts.set(thought.id, thought)
    thoughtVersions.set(version.id, version)
    persist(
      db.transaction('rw', db.personalThoughts, db.thoughtVersions, async () => {
        await db.personalThoughts.put(thought)
        await db.thoughtVersions.put(version)
      }),
      'Could not save the thought',
    )
    return thought
  }

  function updateThought(
    id: ID,
    text: string,
    kind: 'edit' | 'reflection' = 'edit',
  ): PersonalThought | null {
    const t = thoughts.get(id)
    const nextText = text.trim()
    if (!t || !nextText) return null
    if (nextText === t.text) return t
    const now = Date.now()
    const versionNumber = t.version + 1
    const next: PersonalThought = { ...t, text: nextText, updatedAt: now, version: versionNumber }
    const version: ThoughtVersion = {
      id: `${id}:${versionNumber}`,
      thoughtId: id,
      version: versionNumber,
      text: nextText,
      kind,
      createdAt: now,
    }
    thoughts.set(id, next)
    thoughtVersions.set(version.id, version)
    persist(
      db.transaction('rw', db.personalThoughts, db.thoughtVersions, async () => {
        await db.personalThoughts.put(next)
        await db.thoughtVersions.put(version)
      }),
      'Could not save the thought',
    )
    return next
  }

  /** Bring an old wording back as a new version; nothing is overwritten. */
  function restoreThoughtVersion(thoughtId: ID, version: number): PersonalThought | null {
    const v = thoughtVersions.get(`${thoughtId}:${version}`)
    if (!v) return null
    return updateThought(thoughtId, v.text, 'edit')
  }

  function versionsForThought(thoughtId: ID): ThoughtVersion[] {
    return [...thoughtVersions.values()]
      .filter((v) => v.thoughtId === thoughtId)
      .sort((a, b) => b.version - a.version)
  }

  function thoughtsForTopic(topicId: ID): PersonalThought[] {
    const captureIds = new Set(capturesForTopic(topicId).map((c) => c.id))
    return [...thoughts.values()]
      .filter((t) => t.topicId === topicId || (!!t.captureId && captureIds.has(t.captureId)))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  function thoughtsForCapture(captureId: ID): PersonalThought[] {
    return [...thoughts.values()]
      .filter((t) => t.captureId === captureId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  function thoughtsForSource(sourceId: ID): PersonalThought[] {
    return [...thoughts.values()]
      .filter((t) => t.sourceId === sourceId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async function getSourceFile(sourceId: ID): Promise<Blob> {
    const s = sources.get(sourceId)
    if (!s || s.type !== 'pdf') throw new Error('Unknown PDF source')
    const f = await db.files.get(s.fileId)
    if (!f) throw new Error(`The file for "${s.name}" is missing`)
    return markRaw(f.blob)
  }

  return {
    canvas,
    objects,
    sources,
    captures,
    topics,
    captureTopics,
    thoughts,
    thoughtVersions,
    error,
    load,
    updateObject,
    updateObjects,
    bringToFront,
    saveCamera,
    addPdf,
    addPdfObject,
    addYouTube,
    addYouTubeObject,
    updateYouTubeMeta,
    setNoteCapture,
    setCaptureCanvasObject,
    addNote,
    updateNoteText,
    addCapture,
    rollbackCapture,
    deleteCapture,
    removeObject,
    restoreObject,
    selectedId,
    select,
    canvases,
    switchCanvas,
    createCanvas,
    renameCanvas,
    deleteCanvas,
    objectCount,
    findSourceCanvas,
    lastRemoved,
    setSourceLastPage,
    setSourceKnowledgePage,
    setCaptureKnowledgePage,
    updateCaptureText,
    patchCapture,
    createTopic,
    updateTopic,
    renameTopic,
    deleteTopic,
    assignCaptureToTopic,
    unassignCaptureFromTopic,
    setCaptureTopics,
    topicsForCapture,
    capturesForTopic,
    sourcesForTopic,
    createThought,
    updateThought,
    restoreThoughtVersion,
    versionsForThought,
    thoughtsForTopic,
    thoughtsForCapture,
    thoughtsForSource,
    getSourceFile,
  }
})
