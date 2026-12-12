// Detect Next.js / Turbopack dynamic-chunk load failures and decide how to
// recover (Sentry EWIAPP-C).
//
// ── WHY THIS HAPPENS — corrected 2026-08-03 ─────────────────────────────────
//
// The original theory here was "stale deploy": a guard keeps the installed PWA
// open for days, a new deployment ships, the still-open client's router holds
// the PREVIOUS build's content-hashed chunk URLs, those 404, so a reload with a
// fresh manifest fixes it. **That theory no longer holds.** Re-investigating
// EWIAPP-C against production showed:
//
//   - Skew Protection IS enabled — every chunk URL carries `?dpl=<deployment>`,
//     so a previous deployment's assets keep resolving. (The old comment here
//     asserted the opposite; it was written before Skew Protection was turned
//     on and was never revisited.)
//   - Every chunk URL taken from a real EWIAPP-C event still returns 200 with
//     `application/javascript`. A genuinely missing chunk returns a clean 404,
//     so there is no soft-404 / wrong-MIME confusion either.
//   - 83 of the last 104 events carry the CURRENT release and CURRENT `dpl` —
//     clients running the current build failing to fetch current-build chunks.
//     A stale client would report the OLD release, and they overwhelmingly do
//     not.
//   - Turbopack builds the message as
//     `Failed to load chunk ${url} ${reason}${error ? `: ${error}` : ''}`.
//     Real events carry NO `: <cause>` suffix, so the underlying rejection had
//     no error object — the signature of a <script> tag firing `onerror`.
//
// So the dominant cause is TRANSPORT, not staleness: the phone drops signal,
// the PWA is backgrounded mid-fetch, or a carrier proxy kills the request while
// a lazy route chunk loads. Note the service worker caches `/_next/static/*`
// CacheFirst (app/sw.ts rule 9), so a cache miss with no usable connection is a
// hard failure with nothing to fall back to — a chunk is a subresource, so the
// `/offline` navigation fallback never applies to it.
//
// The one-time reload is KEPT: it still fixes the genuine stale-deploy case and
// costs nothing. But a reload cannot fix a dead connection, which is why a
// failure that survives the reload must show a plain "you're offline" message
// rather than a red stack trace — that screen is what 41 users actually hit.
//
// Turbopack throws a GENERIC `Error` whose message is "Failed to load chunk …"
// (webpack used a named `ChunkLoadError`). So we match on the MESSAGE, not the
// error name. We intentionally do NOT match bare "network error" / "Failed to
// fetch": those are data-fetch failures (RSC payloads, Supabase) and must not
// trigger a blind reload — only genuine code-chunk / dynamic-import failures.

const CHUNK_ERROR_RE =
  /Failed to load chunk|Loading chunk [\w-]+ failed|ChunkLoadError|Importing a module script failed|(error|Failed to fetch) (loading )?dynamically imported module/i

export function isChunkLoadError(input: {
  name?: string | null
  message?: string | null
} | null | undefined): boolean {
  if (!input) return false
  if (input.name === 'ChunkLoadError') return true
  return !!input.message && CHUNK_ERROR_RE.test(input.message)
}

// sessionStorage key + window for the reload-loop guard. Shared by the global
// listener (ChunkErrorReloader) and the error-boundary path (useChunkRecovery).
export const CHUNK_RELOAD_KEY = 'ew:chunk-reload-at'
export const CHUNK_RELOAD_WINDOW_MS = 30_000

// Decide whether to reload now. Guards against a reload loop: if we already
// reloaded within the window and the chunk error recurs, the reload didn't fix
// it (connection still down / asset genuinely gone) — stop, and let the caller
// show a message instead of looping.
export function shouldReloadForChunkError(
  lastReloadAt: number | null,
  now: number,
  windowMs: number = CHUNK_RELOAD_WINDOW_MS,
): boolean {
  if (lastReloadAt == null || Number.isNaN(lastReloadAt)) return true
  return now - lastReloadAt >= windowMs
}

// What a caller should do with an error that reached an error boundary:
//   reload     — auto-recover with a one-time reload (the stale-deploy case)
//   offline    — device reports no connection; show the offline message
//   connection — chunk error that already survived a reload; still a
//                connectivity problem from the user's point of view
//   surface    — not a chunk error; render the normal error UI
export type ChunkRecoveryAction = 'reload' | 'offline' | 'connection' | 'surface'

export function planChunkRecovery(input: {
  isChunkError: boolean
  online: boolean
  lastReloadAt: number | null
  now: number
  windowMs?: number
}): ChunkRecoveryAction {
  const { isChunkError, online, lastReloadAt, now, windowMs } = input
  if (!isChunkError) return 'surface'
  // Never reload while the device reports no connection. Document navigations
  // are NetworkOnly in the service worker, so a reload either lands on the
  // /offline page or fails outright — either way the user loses their place for
  // nothing. Show the message and wait for the `online` event instead.
  if (!online) return 'offline'
  if (shouldReloadForChunkError(lastReloadAt, now, windowMs)) return 'reload'
  // A chunk error that survived a reload while nominally online.
  // `navigator.onLine` only means "a network interface is up", not "the
  // internet works" — captive portals and exhausted mobile data both report
  // true. Still a connection problem to the user, so don't show a stack trace.
  return 'connection'
}

// `navigator.onLine` with an SSR/test-safe default. Unknown → assume online, so
// an environment without `navigator` keeps the pre-existing reload behaviour.
export function isOnlineNow(): boolean {
  if (typeof navigator === 'undefined') return true
  return navigator.onLine !== false
}

// sessionStorage access, centralised so the global listener and the boundary
// can't drift apart on key or parsing. Both swallow errors: Safari private mode
// and locked-down WebViews throw on access, and an error path must never
// cascade into a second failure.
export function readLastChunkReload(): number | null {
  try {
    const raw = sessionStorage.getItem(CHUNK_RELOAD_KEY)
    return raw ? Number(raw) : null
  } catch {
    return null
  }
}

export function markChunkReload(now: number): void {
  try {
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now))
  } catch {
    /* private mode / storage disabled — reload anyway, just unguarded */
  }
}
