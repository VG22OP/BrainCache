import { ref } from 'vue'

/**
 * Drag-to-reorder for sidebar lists. The order is a per-computer convenience,
 * so it lives in localStorage and never touches Notion. Items that have no
 * saved position yet keep their default order, after the saved ones.
 */
const PREFIX = 'bc.order.'

// Bumped on every save so computed lists that read it re-sort.
const revision = ref(0)

function readOrder(key: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(PREFIX + key) ?? '[]') as unknown
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function writeOrder(key: string, ids: string[]) {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(ids))
  } catch {}
}

export function applyOrder<T>(items: T[], key: string, idOf: (item: T) => string): T[] {
  void revision.value
  const rank = new Map(readOrder(key).map((id, i) => [id, i]))
  const unranked = Number.MAX_SAFE_INTEGER
  return items
    .map((item, i) => ({ item, i, r: rank.get(idOf(item)) ?? unranked }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.item)
}

let dragging: { key: string; id: string } | null = null
export const dropTarget = ref<string | null>(null)

/**
 * Handlers for one list. `orderedIds` returns the list as currently shown, so
 * dropping an item moves it to the target's place in what the user sees.
 */
export function reorderable(key: string, orderedIds: () => string[]) {
  return {
    dragStart(id: string, e: DragEvent) {
      dragging = { key, id }
      e.dataTransfer?.setData('text/plain', id)
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
    },
    dragOver(id: string, e: DragEvent) {
      if (dragging?.key !== key) return
      e.preventDefault()
      dropTarget.value = id
    },
    drop(id: string, e: DragEvent) {
      e.preventDefault()
      const from = dragging
      dragging = null
      dropTarget.value = null
      if (!from || from.key !== key || from.id === id) return
      const ids = orderedIds()
      if (!ids.includes(from.id) || !ids.includes(id)) return
      const next = ids.filter((x) => x !== from.id)
      next.splice(next.indexOf(id), 0, from.id)
      writeOrder(key, next)
      revision.value++
    },
    dragEnd() {
      dragging = null
      dropTarget.value = null
    },
  }
}
