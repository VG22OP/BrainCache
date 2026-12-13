/**
 * Where the server keeps its few secrets (the Notion integration secret and
 * the AI keys set from Settings → AI). Locally that's files in server/.data/;
 * on Cloudflare it's a Workers KV namespace.
 */
export interface Store {
  get(key: string): Promise<string | null>
  put(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export async function getJson<T>(store: Store, key: string): Promise<T | null> {
  const raw = await store.get(key)
  if (raw == null) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}
