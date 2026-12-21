import type { Store } from './storage/store.js'

/** The authenticated caller, as established by the runtime before any route runs. */
export interface Principal {
  /** Lowercased email; 'local' for the dev server. */
  id: string
  method: 'google' | 'password' | 'local'
  isOwner: boolean
}

export type AppEnv = { Variables: { principal: Principal; store: Store } }
