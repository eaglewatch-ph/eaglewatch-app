// Browser-side Sentry `ignoreErrors` list.
//
// Extracted from the inline array in sentry-lazy.ts so the patterns can be
// unit-tested against the REAL messages we observed in Sentry. That test is the
// whole point: the original auth-lock pattern
// (`/Lock .* was released because another request stole it/`) never matched
// anything the app actually throws — @supabase/auth-js emits
// "Lock broken by another request with the 'steal' option." instead — so
// EWIAPP-Y kept filling the inbox (32 events / 24 users) while the filter
// looked correct on the page. Patterns here must be pinned by a test case
// quoting the observed Sentry title verbatim.
//
// Matching semantics mirror Sentry's `inboundFilters`: a string entry is a
// SUBSTRING match, a RegExp is `.test()`ed. Both run against the bare message
// AND the combined `${type}: ${value}` form, which is why the network patterns
// below allow an optional `TypeError: ` prefix.

export const BROWSER_IGNORE_ERRORS: Array<string | RegExp> = [
  // --- Supabase auth-token refresh races across tabs / on PWA resume ---
  // Benign: one tab steals the navigator.locks lock from another mid-refresh.
  // The refresh still completes; the loser just aborts. Two message variants
  // exist across @supabase/auth-js versions — keep both.
  /Lock .* was released because another request stole it/,
  /Lock broken by another request with the 'steal' option/,

  // --- React DOM cleanup races ---
  // Usually a browser translation / accessibility extension mutating the DOM
  // out from under React. Nothing we can fix in app code.
  /Cannot read properties of null \(reading 'removeChild'\)/,
  /removeChild.*Node/,

  // --- Transient network aborts ---
  // A guard's phone backgrounded, locked, or lost signal mid-request. These
  // arrive with no useful stack, affect one request, and the user simply
  // retries. Anchored deliberately: the near-identical dynamic-import message
  // ("Failed to fetch dynamically imported module") is a STALE-CHUNK error and
  // must keep reporting — see the note at the bottom of this file.
  /^(TypeError: )?Load failed\.?$/, // Safari / iOS
  /^(TypeError: )?Failed to fetch\.?$/, // Chrome / Edge
  /^(TypeError: )?NetworkError when attempting to fetch resource\.?$/, // Firefox
  /^(TypeError: )?network error\.?$/i, // Safari variant

  // --- Signed-out server-action rejection (#2034) ---
  // The middleware answers a session-less server-action POST with a 401 whose text Next throws as an Error on the client
  // (SIGNED_OUT_BODY, lib/auth/signed-out.ts). Expected control flow: surfaces show the signed-out note. The pattern is that
  // constant's text, pinned to it by ignore-errors.test.ts (this file stays dependency-free).
  /^(Error: )?You are signed out\. Sign in again, then try again\.$/,

  // --- Account-gate server-action rejections (#716) ---
  // The same mechanism for a blocked account (lib/auth/account-gate.ts): expected, and repeated on every backoff retry of
  // a queued report. Pinned to those constants by ignore-errors.test.ts.
  /^(Error: )?Your accessibility report is due\. File it first, then try again\.$/,
  /^(Error: )?This login is not active\. Ask the office to turn it on, then try again\.$/,
  /^(Error: )?Finish your required training first, then try again\.$/,
  /^(Error: )?Could not check your account just now\. Try again in a moment\.$/,
]

/**
 * Server and edge Sentry `ignoreErrors` (sentry.server.config.ts / sentry.edge.config.ts), pinned by server-console-logs.test.ts.
 *   - NEXT_REDIRECT / NEXT_NOT_FOUND: the app throws them on purpose in server actions and pages; not bugs.
 *   - "Signed out.": throwSignedOut() (lib/auth/signed-out.ts) in a server action with no signed-in user. Expected, and it
 *     repeats on every backoff retry of a queued report until the user signs in; the redirect it replaced was ignored too.
 *     Anchored so a longer message that merely contains the words still reports.
 */
export const SERVER_IGNORE_ERRORS: Array<string | RegExp> = ['NEXT_REDIRECT', 'NEXT_NOT_FOUND', /^(Error: )?Signed out\.$/]

// Deliberately NOT filtered: chunk-load errors ("Failed to load chunk … from
// module …", EWIAPP-C). ChunkErrorReloader auto-recovers the common case with a
// one-time reload, but `shouldReloadForChunkError` (lib/chunk-error.ts) stops
// reloading if the same error recurs inside 30s — and that surviving error is
// exactly the signal we'd lose by filtering on the message.
//
// Two corrections (2026-08-03): these are NOT "stale-chunk" errors — see the
// investigation in lib/chunk-error.ts, the assets resolve fine and the failing
// clients are on the CURRENT build. And the volume is not negligible: the
// original "3 events / 90 days" here was wrong by ~35x — it is 104 events
// across 41 users in 90 days.
//
// They stay out of this list because filtering by message is too blunt: it
// would also drop a genuine regression where chunks really do stop resolving.
// The connectivity cases are instead captured at level 'info' with a
// `chunk_recovery` tag (lib/use-chunk-recovery.ts), so they remain countable
// without polluting the crash stream.

/**
 * True when `message` would be dropped by the list above. Mirrors Sentry's
 * inboundFilters matching so tests can assert on real observed messages
 * without booting the SDK.
 */
export function isIgnoredBrowserError(message: string): boolean {
  return BROWSER_IGNORE_ERRORS.some((pattern) =>
    typeof pattern === 'string'
      ? message.includes(pattern)
      : pattern.test(message)
  )
}
