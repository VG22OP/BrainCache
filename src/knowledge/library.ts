import { defineStore } from 'pinia'
import { computed, ref, shallowRef, triggerRef, watch } from 'vue'
import { db } from './db'
import type { ID, KnowledgeBlock, KnowledgeContent, KnowledgePage, LibraryState } from './models'
import { getProvider, syncService } from '../sync/syncService'
import { isKnowledgeReader, ProviderError, type KnowledgeReader, type RemotePage } from '../sync/provider'
import { useWorkspace } from '../stores/workspace'

const PROVIDER_ID = 'notion'
const FULL_REFRESH_EVERY_MS = 24 * 60 * 60_000
const EDIT_SKEW_MS = 5 * 60_000 // Notion edit times are minute-rounded; overlap a little
const CHILDREN_FRESH_MS = 10 * 60_000
const CONTENT_FRESH_MS = 10 * 60_000
const MAX_CACHED_CONTENT = 50
const RECENT_COUNT = 8

export type TreeNode =
  | { kind: 'group'; key: string; label: string; count: number; libraryId: string }
  | { kind: 'page'; page: KnowledgePage }

/** A Notion database shown as a section of the sidebar. */
export interface Library {
  id: string
  title: string
  icon?: string
  /** Which captures go there: PDFs (Books) or YouTube (Videos). */
  kind: 'books' | 'videos'
  meta: Record<string, unknown>
}

export interface RecentEntry {
  pageId: ID
  openedAt: number
  title: string
  icon?: string
}

const pageKey = (externalId: string) => `${PROVIDER_ID}:${externalId}`
const byTitle = (a: KnowledgePage, b: KnowledgePage) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' })

function messageOf(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}
/** Patch cached content's timestamps (Dexie's typed update() can't handle the recursive block type). */
async function patchContent(pageId: ID, patch: Partial<Pick<KnowledgeContent, 'openedAt' | 'fetchedAt'>>) {
  await db.transaction('rw', db.knowledgeContent, async () => {
    const c = await db.knowledgeContent.get(pageId)
    if (c) await db.knowledgeContent.put({ ...c, ...patch })
  })
}
function isOfflineError(e: unknown) {
  return !navigator.onLine || (e instanceof ProviderError && e.code === 'unreachable')
}

/**
 * The Knowledge Library: a local, cached projection of the user's selected
 * provider library (a Notion data source). Everything renders from the cache;
 * the provider is only asked in the background, and its answers update the
 * cache. Page content is fetched on open and kept for recently read pages.
 */
export const useLibrary = defineStore('library', () => {
  // A plain Map behind a shallowRef: one trigger per batch, not per page.
  // Holds the pages of every library; each page knows its libraryId.
  const pages = shallowRef(new Map<ID, KnowledgePage>())
  const ready = ref(false)
  const refreshingIds = ref(new Set<string>())
  const refreshing = computed(() => refreshingIds.value.size > 0)
  /** Last refresh error per library, shown in that library's section. */
  const errors = ref(new Map<string, string>())
  const error = computed(() => [...errors.value.values()][0] ?? null)
  const offline = ref(!navigator.onLine)
  const expanded = ref(new Set<string>())
  const loadingChildren = ref(new Set<ID>())
  const recent = ref<RecentEntry[]>([])

  const openPageId = ref<ID | null>(null)
  const content = shallowRef<KnowledgeContent | null>(null)
  const contentLoading = ref(false)
  const contentError = ref<string | null>(null)
  const contentStale = ref(false)

  const conn = computed(() => syncService.state.connections.get(PROVIDER_ID))
  const connected = computed(() => !!conn.value)

  /** Every database the user chose: Books (PDFs) and Videos (YouTube), in that order. */
  const libraries = computed<Library[]>(() => {
    const c = conn.value
    const out: Library[] = []
    const books = c?.destinations?.pdf ?? c?.destination
    const videos = c?.destinations?.youtube
    if (books) out.push({ id: books.id, title: books.title, icon: books.icon, kind: 'books', meta: books.meta })
    if (videos && videos.id !== books?.id) out.push({ id: videos.id, title: videos.title, icon: videos.icon, kind: 'videos', meta: videos.meta })
    return out
  })
  const libraryIds = computed(() => libraries.value.map((l) => l.id))
  /** First library, kept for callers that only need to know one exists. */
  const libraryId = computed(() => libraries.value[0]?.id ?? null)
  const libraryTitle = computed(() => libraries.value[0]?.title ?? null)

  function libraryFor(sourceType: 'pdf' | 'youtube'): Library | undefined {
    return libraries.value.find((l) => l.kind === (sourceType === 'youtube' ? 'videos' : 'books'))
  }

  function libStateOf(id: string): LibraryState {
    const c = conn.value
    // Older connections kept the Books library's state in `library`.
    return c?.libraries?.[id] ?? (id === (c?.destinations?.pdf ?? c?.destination)?.id ? c?.library : undefined) ?? {}
  }
  const libState = computed<LibraryState>(() => (libraryId.value ? libStateOf(libraryId.value) : {}))

  const reader = (): KnowledgeReader => {
    const p = getProvider(PROVIDER_ID)
    if (!isKnowledgeReader(p)) throw new Error('This provider cannot be browsed')
    return p
  }

  /** Folder property in effect for a library: the user's choice, else a sensible automatic pick. */
  function groupPropOf(id: string): string | null {
    const st = libStateOf(id)
    if (st.groupProp !== undefined) return st.groupProp
    const shape = st.shape
    if (!shape || shape.parentProp) return null // a real tree beats folders
    const c = shape.groupCandidates
    return (c.find((x) => /categor|folder|area|shelf|genre|topic|type|collection/i.test(x.name)) ?? (c.length === 1 ? c[0] : null))?.name ?? null
  }
  const groupProp = computed(() => (libraryId.value ? groupPropOf(libraryId.value) : null))

  // ---------- Tree (derived, never fetched per render) ----------

  const childIndex = computed(() => {
    const idx = new Map<string, KnowledgePage[]>()
    const map = pages.value
    for (const p of map.values()) {
      const key = p.parentId && map.has(p.parentId) ? p.parentId : 'root'
      let list = idx.get(key)
      if (!list) idx.set(key, (list = []))
      list.push(p)
    }
    for (const list of idx.values()) list.sort(byTitle)
    return idx
  })

  /** Top of one library's tree: its folders, then pages without a folder. */
  const rootNodesByLibrary = computed(() => {
    const out = new Map<string, TreeNode[]>()
    const roots = childIndex.value.get('root') ?? []
    for (const lib of libraries.value) {
      const mine = roots.filter((p) => p.libraryId === lib.id)
      const prop = groupPropOf(lib.id)
      if (!prop) {
        out.set(lib.id, mine.map((page) => ({ kind: 'page', page })))
        continue
      }
      const groups = new Map<string, number>()
      const loose: TreeNode[] = []
      for (const page of mine) {
        if (page.group) groups.set(page.group, (groups.get(page.group) ?? 0) + 1)
        else loose.push({ kind: 'page', page })
      }
      const folders: TreeNode[] = [...groups]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([label, count]) => ({ kind: 'group', key: `group:${lib.id}:${label}`, label, count, libraryId: lib.id }))
      out.set(lib.id, [...folders, ...loose])
    }
    return out
  })
  const rootNodes = computed(() => (libraryId.value ? (rootNodesByLibrary.value.get(libraryId.value) ?? []) : []))

  function rootNodesOf(id: string): TreeNode[] {
    return rootNodesByLibrary.value.get(id) ?? []
  }

  /** How many pages a library has cached (top-level and nested). */
  function pageCountOf(id: string) {
    let n = 0
    for (const p of pages.value.values()) if (p.libraryId === id) n++
    return n
  }

  function childrenOf(node: TreeNode): TreeNode[] {
    if (node.kind === 'group') {
      const { label, libraryId: lid } = node
      return (childIndex.value.get('root') ?? [])
        .filter((p) => p.libraryId === lid && p.group === label)
        .map((page) => ({ kind: 'page', page }))
    }
    return (childIndex.value.get(node.page.id) ?? []).map((page) => ({ kind: 'page', page }))
  }

  function nodeKey(node: TreeNode) {
    return node.kind === 'group' ? node.key : node.page.id
  }

  function hasChildren(node: TreeNode) {
    if (node.kind === 'group') return true
    if (childIndex.value.has(node.page.id)) return true
    return node.page.hasChildren !== false // unknown until looked up
  }

  const recentPages = computed(() =>
    recent.value.slice(0, RECENT_COUNT).map((r) => {
      const p = pages.value.get(r.pageId)
      return p ? { ...r, title: p.title, icon: p.icon } : r
    }),
  )

  /** Title/icon/url of any page we know: from the tree, else from its cached content. */
  const openPageMeta = computed(() => {
    const id = openPageId.value
    if (!id) return null
    const p = pages.value.get(id)
    const c = content.value?.pageId === id ? content.value : null
    const r = recent.value.find((x) => x.pageId === id)
    return {
      id,
      title: p?.title ?? c?.title ?? r?.title ?? 'Untitled',
      icon: p?.icon ?? c?.icon ?? r?.icon,
      url: p?.url ?? c?.url,
      linkedSourceId: p?.linkedSourceId,
    }
  })

  function search(query: string, limit = 50) {
    const q = query.trim().toLowerCase()
    if (!q) return []
    const hits: { page: KnowledgePage; rank: number }[] = []
    for (const p of pages.value.values()) {
      const t = p.title.toLowerCase()
      const i = t.indexOf(q)
      if (i >= 0) hits.push({ page: p, rank: i === 0 ? 0 : t.includes(` ${q}`) ? 1 : 2 })
    }
    hits.sort((a, b) => a.rank - b.rank || byTitle(a.page, b.page))
    return hits.slice(0, limit).map((h) => h.page)
  }

  // ---------- Cache ----------

  // Expanded nodes are keyed by page / folder ids, which are unique across libraries.
  const EXPANDED_KEY = 'bc.libraryExpanded'
  function readExpanded() {
    const set = new Set<string>()
    try {
      for (const k of JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? '[]') as string[]) set.add(k)
      // Earlier versions kept one list per library; fold them in.
      for (const id of libraryIds.value) {
        for (const k of JSON.parse(localStorage.getItem(`${EXPANDED_KEY}.${id}`) ?? '[]') as string[]) {
          set.add(k.startsWith('group:') && k.split(':').length === 2 ? `group:${id}:${k.slice(6)}` : k)
        }
      }
    } catch {}
    return set
  }
  function saveExpanded() {
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded.value]))
    } catch {}
  }

  async function loadCache() {
    const ids = libraryIds.value
    if (!ids.length) {
      pages.value = new Map()
      recent.value = []
      ready.value = true
      return
    }
    const list = await db.knowledgePages.where('libraryId').anyOf(ids).toArray()
    if (libraryIds.value.join() !== ids.join()) return // libraries changed meanwhile
    pages.value = new Map(list.map((p) => [p.id, p]))
    expanded.value = readExpanded()
    const opened = await db.knowledgeContent
      .orderBy('openedAt')
      .reverse()
      .filter((c) => !!c.libraryId && ids.includes(c.libraryId))
      .limit(RECENT_COUNT * 2)
      .toArray()
    recent.value = opened.map((c) => ({ pageId: c.pageId, openedAt: c.openedAt, title: c.title, icon: c.icon }))
    ready.value = true
  }

  function toPage(r: RemotePage, prev: KnowledgePage | undefined, libId: string, extra: Partial<KnowledgePage> = {}): KnowledgePage {
    return {
      id: pageKey(r.externalId),
      providerId: PROVIDER_ID,
      externalId: r.externalId,
      libraryId: libId,
      parentId: r.parentExternalId ? pageKey(r.parentExternalId) : null,
      group: r.group,
      title: r.title,
      icon: r.icon,
      url: r.url,
      ...(r.linkedSourceId ? { linkedSourceId: r.linkedSourceId } : {}),
      hasChildren: prev?.hasChildren,
      childrenLoadedAt: prev?.childrenLoadedAt,
      editedAt: r.editedAt,
      syncedAt: Date.now(),
      ...extra,
    }
  }

  /** Remove pages (and anything nested under them) from memory and Dexie. */
  function collectWithDescendants(ids: ID[], map: Map<ID, KnowledgePage>) {
    const out = new Set(ids)
    let grew = true
    while (grew) {
      grew = false
      for (const p of map.values()) {
        if (p.parentId && out.has(p.parentId) && !out.has(p.id)) {
          out.add(p.id)
          grew = true
        }
      }
    }
    return [...out]
  }

  async function applyChanges(upserts: KnowledgePage[], deletes: ID[]) {
    const next = new Map(pages.value)
    for (const p of upserts) next.set(p.id, p)
    const gone = deletes.length ? collectWithDescendants(deletes, next) : []
    for (const id of gone) next.delete(id)
    pages.value = next
    await db.transaction('rw', db.knowledgePages, db.knowledgeContent, async () => {
      if (upserts.length) await db.knowledgePages.bulkPut(upserts)
      if (gone.length) {
        await db.knowledgePages.bulkDelete(gone)
        await db.knowledgeContent.bulkDelete(gone)
      }
    })
    if (gone.length) recent.value = recent.value.filter((r) => !gone.includes(r.pageId))
  }

  async function saveLibraryState(id: string, patch: Partial<LibraryState>) {
    const c = conn.value
    if (!c) return
    const next = { ...libStateOf(id), ...patch }
    await syncService.saveConnection({ ...c, libraries: { ...c.libraries, [id]: next } })
  }

  function setMapEntry<K, V>(r: { value: Map<K, V> }, k: K, v: V | undefined) {
    const m = new Map(r.value)
    if (v === undefined) m.delete(k)
    else m.set(k, v)
    r.value = m
  }

  // ---------- Refresh (background, never blocks rendering) ----------

  /** Refresh every library, or just one. */
  async function refresh(opts: { full?: boolean; libraryId?: string } = {}) {
    for (const lib of libraries.value) {
      if (opts.libraryId && lib.id !== opts.libraryId) continue
      await refreshOne(lib, opts)
    }
  }

  async function refreshOne(lib: Library, opts: { full?: boolean }) {
    const id = lib.id
    if (refreshingIds.value.has(id)) return
    if (!navigator.onLine) {
      offline.value = true
      return
    }
    refreshingIds.value = new Set(refreshingIds.value).add(id)
    try {
      const r = reader()
      let st = libStateOf(id)
      if (!st.shape || opts.full) {
        const shape = await r.describeLibrary(id)
        await saveLibraryState(id, { shape })
        st = libStateOf(id)
      }
      const started = Date.now()
      const hasPages = pageCountOf(id) > 0
      const full = opts.full || !st.fullSyncedAt || started - st.fullSyncedAt > FULL_REFRESH_EVERY_MS || !hasPages
      const meta = lib.meta as { sourceIdProp?: string | null }
      const query = {
        editedAfter: full ? undefined : Math.max(0, (st.syncedAt ?? 0) - EDIT_SKEW_MS),
        groupProp: groupPropOf(id) ?? undefined,
        parentProp: st.shape?.parentProp ?? undefined,
        sourceIdProp: meta?.sourceIdProp ?? undefined,
      }
      const seen = new Set<ID>()
      const upserts: KnowledgePage[] = []
      const deletes: ID[] = []
      let cursor: string | undefined
      do {
        const res = await r.listPages(id, { ...query, cursor })
        if (!libraryIds.value.includes(id)) return // library removed mid-refresh
        for (const rp of res.pages) {
          const key = pageKey(rp.externalId)
          seen.add(key)
          if (rp.archived) deletes.push(key)
          else upserts.push(toPage(rp, pages.value.get(key), id))
        }
        cursor = res.nextCursor
      } while (cursor)
      if (full) {
        // Rows of this library we hold that Notion no longer returns were deleted or un-shared.
        for (const p of pages.value.values()) if (p.libraryId === id && !p.nested && !seen.has(p.id)) deletes.push(p.id)
      }
      await applyChanges(upserts, deletes)
      await saveLibraryState(id, { syncedAt: started, ...(full ? { fullSyncedAt: started } : {}) })
      setMapEntry(errors, id, undefined)
      offline.value = false
    } catch (e) {
      if (isOfflineError(e)) offline.value = true
      else {
        const msg = e instanceof ProviderError && e.code === 'unauthorized' ? 'Notion connection expired. Reconnect in Settings.' : messageOf(e)
        setMapEntry(errors, id, msg)
      }
    } finally {
      const s = new Set(refreshingIds.value)
      s.delete(id)
      refreshingIds.value = s
    }
  }

  async function setGroupProp(id: string, prop: string | null | undefined) {
    await saveLibraryState(id, { groupProp: prop })
    await refresh({ full: true, libraryId: id }) // group values come from the provider
  }

  // ---------- Lazy children ----------

  async function loadChildren(page: KnowledgePage, force = false) {
    if (loadingChildren.value.has(page.id)) return
    if (!force && page.childrenLoadedAt && Date.now() - page.childrenLoadedAt < CHILDREN_FRESH_MS) return
    if (!navigator.onLine) return
    loadingChildren.value.add(page.id)
    triggerRef(loadingChildren)
    try {
      const kids = await reader().listChildren(page.externalId)
      const keep = new Set(kids.map((k) => pageKey(k.externalId)))
      const stale = [...pages.value.values()].filter((p) => p.nested && p.parentId === page.id && !keep.has(p.id)).map((p) => p.id)
      const upserts = kids
        .filter((k) => !k.archived)
        .map((k) => toPage(k, pages.value.get(pageKey(k.externalId)), page.libraryId, { nested: true, group: null }))
      const relationKids = (childIndex.value.get(page.id) ?? []).some((p) => !p.nested)
      upserts.push({ ...page, hasChildren: upserts.length > 0 || relationKids, childrenLoadedAt: Date.now() })
      await applyChanges(upserts, stale)
    } catch (e) {
      if (isOfflineError(e)) offline.value = true
      else if (e instanceof ProviderError && e.code === 'not_found') await applyChanges([], [page.id])
      else setMapEntry(errors, page.libraryId, messageOf(e))
    } finally {
      loadingChildren.value.delete(page.id)
      triggerRef(loadingChildren)
    }
  }

  function toggle(node: TreeNode) {
    const key = nodeKey(node)
    const set = new Set(expanded.value)
    if (set.has(key)) set.delete(key)
    else {
      set.add(key)
      if (node.kind === 'page') void loadChildren(node.page)
    }
    expanded.value = set
    saveExpanded()
  }

  // ---------- Reader ----------

  async function openPage(id: ID, hint?: { title?: string; icon?: string }) {
    openPageId.value = id
    contentError.value = null
    contentStale.value = false
    const cached = (await db.knowledgeContent.get(id)) ?? null
    if (openPageId.value !== id) return
    content.value = cached
    const now = Date.now()
    const known = pages.value.get(id)
    const entry: RecentEntry = {
      pageId: id,
      openedAt: now,
      title: known?.title ?? cached?.title ?? hint?.title ?? 'Untitled',
      icon: known?.icon ?? cached?.icon ?? hint?.icon,
    }
    recent.value = [entry, ...recent.value.filter((r) => r.pageId !== id)].slice(0, RECENT_COUNT * 2)
    if (cached) void patchContent(id, { openedAt: now })

    const page = pages.value.get(id)
    const fresh = cached && (!page || page.editedAt <= cached.editedAt) && now - cached.fetchedAt < CONTENT_FRESH_MS
    if (fresh) return
    await fetchContent(id, cached)
  }

  async function fetchContent(id: ID, cached: KnowledgeContent | null) {
    if (!navigator.onLine) {
      offline.value = true
      contentStale.value = !!cached
      if (!cached) contentError.value = 'Offline, and this page isn’t cached yet.'
      return
    }
    contentLoading.value = true
    try {
      const res = await reader().getPage(id.slice(PROVIDER_ID.length + 1))
      if (openPageId.value !== id) return
      if (res.page.archived) {
        await applyChanges([], [id])
        content.value = null
        contentError.value = 'This page was deleted or archived in Notion.'
        return
      }
      const prev = pages.value.get(id)
      // Keep tree metadata current; pages reached via links stay out of the tree.
      if (prev) {
        await applyChanges([{ ...prev, title: res.page.title, icon: res.page.icon, url: res.page.url ?? prev.url, editedAt: res.page.editedAt }], [])
      }
      const now = Date.now()
      const next: KnowledgeContent = {
        pageId: id,
        libraryId: prev?.libraryId ?? libraryId.value ?? undefined,
        title: res.page.title,
        icon: res.page.icon,
        url: res.page.url,
        blocks: res.blocks,
        editedAt: res.page.editedAt,
        fetchedAt: now,
        openedAt: now,
      }
      content.value = next
      contentStale.value = false
      offline.value = false
      await db.knowledgeContent.put(next)
      await pruneContent()
    } catch (e) {
      if (openPageId.value !== id) return
      if (e instanceof ProviderError && e.code === 'not_found') {
        await applyChanges([], [id])
        content.value = null
        contentError.value = 'This page was deleted in Notion, or is no longer shared with the integration.'
        return
      }
      if (isOfflineError(e)) offline.value = true
      if (cached) contentStale.value = true
      else contentError.value = isOfflineError(e) ? 'Offline, and this page isn’t cached yet.' : `Couldn’t load this page: ${messageOf(e)}`
    } finally {
      contentLoading.value = false
    }
  }

  // ---------- Page actions (sidebar ⋯ menu) ----------

  function setTitleLocally(id: ID, title: string) {
    const p = pages.value.get(id)
    if (p) {
      const next = new Map(pages.value)
      next.set(id, { ...p, title })
      pages.value = next
      void db.knowledgePages.put({ ...p, title })
    }
    recent.value = recent.value.map((r) => (r.pageId === id ? { ...r, title } : r))
    if (content.value?.pageId === id) content.value = { ...content.value, title }
    void db.transaction('rw', db.knowledgeContent, async () => {
      const c = await db.knowledgeContent.get(id)
      if (c) await db.knowledgeContent.put({ ...c, title })
    })
  }

  /** Rename in Notion; the sidebar updates at once and reverts if Notion refuses. */
  async function renamePage(id: ID, title: string) {
    const t = title.trim()
    const before = pages.value.get(id)?.title ?? recent.value.find((r) => r.pageId === id)?.title
    if (!t || t === before) return
    setTitleLocally(id, t)
    try {
      await reader().renamePage(id.slice(PROVIDER_ID.length + 1), t)
    } catch (e) {
      if (before !== undefined) setTitleLocally(id, before)
      throw new Error(`Couldn’t rename in Notion: ${messageOf(e)}`)
    }
  }

  /** Move a page (and so its sub-pages) to Notion's trash, then drop it here. */
  async function trashPage(id: ID) {
    try {
      await reader().trashPage(id.slice(PROVIDER_ID.length + 1))
    } catch (e) {
      if (!(e instanceof ProviderError && e.code === 'not_found')) throw new Error(`Couldn’t delete in Notion: ${messageOf(e)}`)
    }
    if (openPageId.value === id) closePage()
    await applyChanges([], [id])
    recent.value = recent.value.filter((r) => r.pageId !== id)
  }

  function reloadOpenPage() {
    const id = openPageId.value
    if (id) void fetchContent(id, content.value)
  }

  function closePage() {
    openPageId.value = null
    content.value = null
    contentError.value = null
  }

  async function pruneContent() {
    const n = await db.knowledgeContent.count()
    if (n <= MAX_CACHED_CONTENT) return
    const old = await db.knowledgeContent.orderBy('openedAt').limit(n - MAX_CACHED_CONTENT).primaryKeys()
    await db.knowledgeContent.bulkDelete(old)
  }

  /** Children of a toggle / nested block, fetched when it's opened in the reader. */
  async function loadBlockChildren(blockId: string) {
    const c = content.value
    if (!c) return
    const kids = await reader().getBlockChildren(blockId)
    const fill = (list: KnowledgeBlock[]): KnowledgeBlock[] =>
      list.map((b) => (b.id === blockId ? { ...b, children: kids } : b.children ? { ...b, children: fill(b.children) } : b))
    const next = { ...c, blocks: fill(c.blocks) }
    if (openPageId.value === c.pageId) content.value = next
    await db.knowledgeContent.put(next)
  }

  // ---------- Capture → Knowledge Page links ----------

  let linked = false
  function linkSyncedCaptures() {
    if (linked) return
    linked = true
    syncService.onPushed(({ captureId, sourceId, providerId, result }) => {
      if (!result.containerId) return
      const pageId = `${providerId}:${result.containerId}`
      const ws = useWorkspace()
      ws.setCaptureKnowledgePage(captureId, pageId)
      if (!ws.sources.get(sourceId)?.knowledgePageId) ws.setSourceKnowledgePage(sourceId, pageId)
      // The page changed in Notion: refetch its content next time (or now, if it's open).
      void patchContent(pageId, { fetchedAt: 0 })
      if (openPageId.value === pageId) reloadOpenPage()
      // A brand-new source page should show up in the tree soon.
      if (!pages.value.has(pageId)) setTimeout(() => void refresh(), 1500)
    })
  }

  async function init() {
    linkSyncedCaptures()
    window.addEventListener('online', () => {
      offline.value = false
      void refresh()
    })
    window.addEventListener('offline', () => (offline.value = true))
    await loadCache()
    void refresh()
  }

  // A library added, removed or switched: show the cache at once, then refresh.
  watch(
    () => libraryIds.value.join(),
    async (ids, prev) => {
      if (ids === prev || !ready.value) return
      if (openPageId.value && !pages.value.get(openPageId.value)) closePage()
      await loadCache()
      void refresh()
    },
  )

  return {
    pages,
    ready,
    refreshing,
    error,
    offline,
    expanded,
    loadingChildren,
    recentPages,
    renamePage,
    trashPage,
    openPageMeta,
    connected,
    libraries,
    libraryId,
    libraryTitle,
    libraryFor,
    libState,
    libStateOf,
    groupProp,
    groupPropOf,
    rootNodes,
    rootNodesOf,
    pageCountOf,
    refreshingIds,
    errors,
    openPageId,
    content,
    contentLoading,
    contentError,
    contentStale,
    init,
    refresh,
    setGroupProp,
    childrenOf,
    nodeKey,
    hasChildren,
    toggle,
    loadChildren,
    search,
    openPage,
    reloadOpenPage,
    closePage,
    loadBlockChildren,
  }
})
