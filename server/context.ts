import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Who is making the current request, and the AI settings that apply to them.
 * Kept per request (not in module globals or process.env) because one server
 * instance handles many users at once.
 */
export interface AiState {
  saved: Record<string, string>
  /** The server's own env values, lent to the owner only. */
  fallback: Record<string, string>
  values: Record<string, string>
}

export interface RequestContext {
  userId: string
  ai: AiState
}

const storage = new AsyncLocalStorage<RequestContext>()

export const withRequestContext = <T>(ctx: RequestContext, run: () => T) => storage.run(ctx, run)

export function requestContext() {
  const ctx = storage.getStore()
  if (!ctx) throw new Error('No request context')
  return ctx
}

/** An AI setting for the current user. */
export const setting = (name: string): string | undefined => requestContext().ai.values[name]
