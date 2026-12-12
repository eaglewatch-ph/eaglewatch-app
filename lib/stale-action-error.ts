// Detect a Server Action that failed because the client is running a build
// that no longer exists on the server (Sentry EWIAPP-D).
//
// Why this happens: same root cause as the chunk errors in lib/chunk-error.ts —
// guards keep the installed PWA open for a whole shift, and the project has no
// Skew Protection. After a deploy the still-open client posts to a Server
// Action ID that the new build doesn't have. Next's
// router-reducer/reducers/server-action-reducer.ts then throws
// "An unexpected response was received from the server." as an unhandled
// rejection, and the user's submission is simply lost with no feedback.
//
// This is deliberately NOT handled the way chunk errors are. A chunk failure
// has no user input at risk, so ChunkErrorReloader reloads immediately. A
// failed action means the guard just submitted a form — reloading would throw
// away their typed text and attached photos. So we detect, tell them, and let
// them choose. See components/StaleDeployNotice.tsx.
//
// Match ONLY these two exact Next signatures. Generic "Failed to fetch" /
// "network error" rejections are ordinary flaky-connection noise on guard
// phones (Sentry EWIAPP-Z / EWIAPP-H) and must not raise a scary banner.

const STALE_ACTION_RE =
  /An unexpected response was received from the server|Failed to find Server Action/i

export function isStaleServerActionError(input: {
  name?: string | null
  message?: string | null
} | null | undefined): boolean {
  if (!input) return false
  return !!input.message && STALE_ACTION_RE.test(input.message)
}

// Normalise whatever lands in an ErrorEvent / PromiseRejectionEvent into the
// { name, message } shape the matcher expects. Rejections carry an Error, a
// bare string, or occasionally a plain object.
export function toErrorShape(
  reason: unknown,
): { name?: string; message?: string } {
  if (typeof reason === 'string') return { message: reason }
  if (reason && typeof reason === 'object') {
    const r = reason as { name?: unknown; message?: unknown }
    return {
      name: typeof r.name === 'string' ? r.name : undefined,
      message: typeof r.message === 'string' ? r.message : undefined,
    }
  }
  return {}
}
