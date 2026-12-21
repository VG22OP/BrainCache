import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Load local configuration before any module reads process.env.
 *
 * Precedence: real environment variables, then `.env.local`, then `.env`.
 * `process.loadEnvFile` never overrides a variable that is already set, so
 * loading `.env.local` first makes it win over `.env`.
 */
export function loadEnvFiles() {
  // process.loadEnvFile exists in Node 20.12+. Older runtimes can still use
  // real environment variables.
  if (typeof process.loadEnvFile !== 'function') return
  for (const file of ['.env.local', '.env']) {
    const path = resolve(process.cwd(), file)
    if (existsSync(path)) process.loadEnvFile(path)
  }
}

loadEnvFiles()
