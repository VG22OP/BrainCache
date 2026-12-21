/**
 * Who may sign in, read from the Worker's vars and secrets.
 *
 * - ALLOWED_EMAILS: who has an account. The first address is the owner. Add
 *   "*" to let any verified Google account sign up.
 * - GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET: Google sign-in, the way in for everyone.
 * - APP_PASSWORD (optional): a backup for the owner only. It can't be used for
 *   anyone else's account, since knowing it would mean reading their data.
 * - SESSION_SECRET: signs sessions. DATA_KEY (optional) encrypts stored
 *   secrets; SESSION_SECRET is used when it isn't set.
 */
export interface AuthEnv {
  APP_PASSWORD?: string
  SESSION_SECRET?: string
  DATA_KEY?: string
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  ALLOWED_EMAILS?: string
}

export interface AuthConfig {
  sessionSecret: string
  dataKey: string
  owner: string
  allowed: Set<string>
  openSignup: boolean
  password: string | null
  google: { clientId: string; clientSecret: string } | null
}

/** null when the deployment can't safely serve anyone. */
export function authConfig(env: AuthEnv): AuthConfig | null {
  const sessionSecret = env.SESSION_SECRET?.trim()
  if (!sessionSecret) return null
  const list = (env.ALLOWED_EMAILS ?? '')
    .split(/[\s,;]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
  const emails = list.filter((e) => e !== '*')
  const owner = emails[0]
  if (!owner) return null
  const clientId = env.GOOGLE_CLIENT_ID?.trim()
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim()
  const google = clientId && clientSecret ? { clientId, clientSecret } : null
  const password = env.APP_PASSWORD?.trim() || null
  if (!google && !password) return null
  return {
    sessionSecret,
    dataKey: env.DATA_KEY?.trim() || sessionSecret,
    owner,
    allowed: new Set(emails),
    openSignup: list.includes('*'),
    password,
    google,
  }
}

export const mayUse = (cfg: AuthConfig, email: string) => cfg.openSignup || cfg.allowed.has(email)
