import type { Store } from './store.js'

/**
 * One user's view of the store: keys are namespaced by user and values are
 * encrypted at rest (AES-256-GCM), so a dump of the KV namespace doesn't
 * reveal anyone's Notion secret or AI keys.
 *
 * The owner also reads the un-namespaced, unencrypted keys that single-user
 * versions wrote, so upgrading keeps their connection.
 */

const PREFIX = 'enc1:'
const enc = new TextEncoder()

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b))
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

async function dataKey(secret: string) {
  const hash = await crypto.subtle.digest('SHA-256', enc.encode(`braincache-data:${secret}`))
  return crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export function userStore(base: Store, userId: string, secret: string, isOwner: boolean): Store {
  const name = (key: string) => `u:${userId}:${key}`
  // Binding the ciphertext to its name stops one record being copied over another.
  const aad = (key: string) => enc.encode(name(key))
  return {
    async get(key) {
      const raw = await base.get(name(key))
      if (raw == null) return isOwner ? base.get(key) : null
      if (!raw.startsWith(PREFIX)) return null
      const [iv, data] = raw.slice(PREFIX.length).split(':')
      try {
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: unb64(iv!), additionalData: aad(key) },
          await dataKey(secret),
          unb64(data!),
        )
        return new TextDecoder().decode(plain)
      } catch {
        return null
      }
    },
    async put(key, value) {
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(key) }, await dataKey(secret), enc.encode(value))
      await base.put(name(key), `${PREFIX}${b64(iv)}:${b64(new Uint8Array(data))}`)
      if (isOwner) await base.delete(key)
    },
    async delete(key) {
      await base.delete(name(key))
      if (isOwner) await base.delete(key)
    },
  }
}
