// Plain module (not 'use server'): the outer-catch rules every managed-list action shares — the tag/label actions
// (non-conforming-tags) and the store-type actions. Each caller keeps its own generic copy and log line.

/** A redirect() inside a try block surfaces as a NEXT_REDIRECT error: the catch must rethrow it, never swallow it. */
export function rethrowNextRedirect(e: unknown): void {
  const digest = (e as { digest?: unknown } | null)?.digest
  if (typeof digest === 'string' && digest.startsWith('NEXT_REDIRECT')) throw e
}

/**
 * The message for an action's outer catch: a redirect is rethrown, a gate denial (requireAdmin throws
 * `Forbidden: admin role required`) passes through unlogged, anything else is the caller's generic copy with the raw
 * error logged under the caller's constant `logMessage` (never the exception text in the returned copy).
 */
export function failureMessage(e: unknown, what: string, generic: string, logMessage: string): string {
  rethrowNextRedirect(e)
  const message = (e as { message?: unknown } | null)?.message
  if (typeof message === 'string' && message.startsWith('Forbidden')) return message
  // log-args-ok: `logMessage` is the caller's constant '[tag] …' string (every call site passes a literal).
  console.error(logMessage, { op: what, error: e })
  return generic
}
