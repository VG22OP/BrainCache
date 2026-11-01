import type { Capture, ProviderConnection, SyncRecord } from '../knowledge/models'

export interface CaptureSyncNotice {
  kind: 'error' | 'pending' | 'local' | 'synced'
  text: string
  action?: 'retry' | 'sync'
  href?: string
}

/**
 * One line explaining why a video's captures are or are not in Notion.
 * Failed pushes win over queued ones, which win over local-only captures.
 */
export function captureSyncNotice(
  captures: Capture[],
  records: Map<string, SyncRecord>,
  notion: ProviderConnection | undefined,
): CaptureSyncNotice | null {
  if (!captures.length) return null
  const failed = captures.filter((c) => records.get(c.id)?.status === 'failed')
  const pending = captures.filter((c) => {
    const status = records.get(c.id)?.status
    return status === 'pending' || status === 'syncing'
  })
  const local = captures.filter((c) => !records.get(c.id))
  const synced = captures.filter((c) => records.get(c.id)?.status === 'synced')
  const ready = !!notion?.destination

  if (failed.length) {
    const last = records.get(failed[0].id)
    return {
      kind: 'error',
      text: `${failed.length} capture${failed.length === 1 ? '' : 's'} failed to sync to Notion${last?.lastError ? `: ${last.lastError}` : '.'}`,
      action: 'retry',
    }
  }
  if (pending.length) {
    return {
      kind: 'pending',
      text: `Syncing ${pending.length} capture${pending.length === 1 ? '' : 's'} to Notion…`,
    }
  }
  if (local.length) {
    return ready
      ? {
          kind: 'local',
          text: `${local.length} capture${local.length === 1 ? ' is' : 's are'} not in Notion yet.`,
          action: 'sync',
        }
      : {
          kind: 'local',
          text: `${local.length} capture${local.length === 1 ? ' is' : 's are'} saved locally. Choose a Notion library to sync.`,
        }
  }
  if (synced.length) {
    const rec = records.get(synced[0].id)
    return {
      kind: 'synced',
      text: `All ${synced.length} capture${synced.length === 1 ? '' : 's'} synced to Notion.`,
      ...(rec?.externalUrl ? { href: rec.externalUrl } : {}),
    }
  }
  return null
}
