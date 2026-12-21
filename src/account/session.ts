/**
 * Who is signed in, learned before the app starts so each account opens its own
 * local database. Must not import anything that opens one.
 */
export interface Account {
  id: string
  method: 'google' | 'password' | 'local'
  isOwner: boolean
}

const DB_KEY = 'bc.db'
const OWNER_DB = 'braincache'

export let account: Account | null = null
let dbName = OWNER_DB

/** The owner keeps the original database name, so existing notes stay put. */
export const databaseName = () => dbName

function toSignIn() {
  location.assign('/login')
}

/** Send the user to sign in again when a session ends while the app is open. */
function watchForSignOut() {
  const real = window.fetch.bind(window)
  window.fetch = async (...args) => {
    const res = await real(...args)
    if (res.status === 401 && res.headers.get('x-bc-auth') === 'required') toSignIn()
    return res
  }
}

export async function loadAccount(): Promise<boolean> {
  try {
    const res = await fetch('/api/me')
    if (res.status === 401) {
      toSignIn()
      return false
    }
    if (res.ok) {
      account = (await res.json()) as Account
      dbName = account.isOwner ? OWNER_DB : `${OWNER_DB}:${account.id}`
      localStorage.setItem(DB_KEY, dbName)
    } else {
      dbName = localStorage.getItem(DB_KEY) ?? OWNER_DB
    }
  } catch {
    // Offline or the API is down: reopen whatever this browser used last.
    dbName = localStorage.getItem(DB_KEY) ?? OWNER_DB
  }
  watchForSignOut()
  return true
}
