import { ref } from 'vue'
import { useLibrary } from '../../knowledge/library'
import { useWorkspace } from '../../stores/workspace'
import type { ID, Source } from '../../knowledge/models'
import { syncService } from '../../sync/syncService'

/** The page whose row is showing a rename field (one at a time, tree or Recent). */
const renamingPageId = ref<ID | null>(null)
/** Where the rename started, so the same page in Recent doesn't also open a field. */
const renamingIn = ref<'tree' | 'recent' | null>(null)

export function usePageActions() {
  const lib = useLibrary()
  const ws = useWorkspace()

  function startRename(id: ID, where: 'tree' | 'recent') {
    renamingPageId.value = id
    renamingIn.value = where
  }

  function cancelRename() {
    renamingPageId.value = null
    renamingIn.value = null
  }

  async function commitRename(id: ID, title: string) {
    cancelRename()
    try {
      await lib.renamePage(id, title)
    } catch (e) {
      ws.error = e instanceof Error ? e.message : String(e)
    }
  }

  async function deletePage(id: ID, title: string) {
    const ok = confirm(
      `Delete “${title}”?\n\nIt moves to Notion’s trash with any pages inside it, and you can restore it from there for 30 days. ` +
        'Highlights and notes saved in BrainCache are kept.',
    )
    if (!ok) return
    try {
      await lib.trashPage(id)
      // Sources that sent captures to this page go back to their own page.
      for (const s of ws.sources.values()) if (s.knowledgePageId === id) ws.setSourceKnowledgePage(s.id, undefined)
    } catch (e) {
      ws.error = e instanceof Error ? e.message : String(e)
    }
  }

  /**
   * The stored PDF or video a Notion page holds notes for, if this browser has
   * it: the page's linked source, a source or capture filed to the page, or a
   * capture that was synced into it.
   */
  function sourceForPage(id: ID): Source | null {
    const ids: ID[] = []
    const linked = lib.pages.get(id)?.linkedSourceId ?? (lib.openPageMeta?.id === id ? lib.openPageMeta.linkedSourceId : undefined)
    if (linked) ids.push(linked)
    for (const s of ws.sources.values()) if (s.knowledgePageId === id) ids.push(s.id)
    for (const c of ws.captures.values()) if (c.knowledgePageId === id) ids.push(c.sourceId)
    for (const sid of ids) {
      const s = ws.sources.get(sid)
      if (s) return s
    }
    // Captures synced into this page: their Notion URL carries the page id.
    const bare = id.slice(id.indexOf(':') + 1).replace(/-/g, '')
    for (const c of ws.captures.values()) {
      const url = syncService.state.records.get(c.id)?.externalUrl
      if (url && url.replace(/-/g, '').includes(bare)) {
        const s = ws.sources.get(c.sourceId)
        if (s) return s
      }
    }
    return null
  }

  return { sourceForPage, renamingPageId, renamingIn, startRename, cancelRename, commitRename, deletePage }
}
