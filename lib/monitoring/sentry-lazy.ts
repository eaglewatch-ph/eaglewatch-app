// Lazy Sentry browser SDK loader.
//
// The Sentry browser SDK (`@sentry/core` + `@sentry/browser` + `@sentry/nextjs`)
// is ~50 kB gzipped and, under turbopack-prod, ships in full to EVERY route the
// moment `Sentry.init()` is referenced eagerly — including the guard phone pages
// on Slow-4G. Tree-shaking does NOT trim it (turbopack ignores Sentry's webpack
// treeshake flags), so the SDK stays out of the eager module graph and is pulled
// in on demand. (PWA perf overhaul, PR11; hardened in PR11b.)
//
// This module is the single dynamic-import boundary. The only `@sentry/nextjs`
// reference that survives compilation is the runtime `import()` below — the
// `import type` is erased — so importing from here adds NOTHING to the
// importer's bundle; the SDK lands in its own async chunk.
//
// Crash coverage model:
//   - instrumentation-client.ts installs lightweight pre-init listeners
//     (lib/monitoring/pre-init-capture.ts) that buffer anything thrown before
//     the SDK is up, and registers a flush via onSentryReady().
//   - The flush fires as soon as init completes — by WHOEVER triggered the
//     load (idle callback, first uncaught error, or a crash path calling
//     captureExceptionLazy) — so there is no window where both the temp
//     listeners and Sentry's globalHandlers are live.
//   - A failed chunk fetch is NOT cached: the next trigger retries.

import type * as SentryType from '@sentry/nextjs'
// Static import is deliberate: ./ignore-errors is a dependency-free list of
// regex literals (<1 kB), so pulling it into the eager instrumentation-client
// graph costs nothing measurable. The First-Load budget this file guards is
// about the ~50 kB SDK below, which stays behind the dynamic import().
import { BROWSER_IGNORE_ERRORS } from './ignore-errors'
import { tagStreamingRsCrash } from './hydration-signal'
import { currentAppHost } from '@/lib/app-host'

type SentryModule = typeof SentryType

let sentryPromise: Promise<SentryModule> | null = null
let readySentry: SentryModule | null = null
const readyCallbacks: Array<(sentry: SentryModule) => void> = []

/**
 * Register a callback fired exactly once, as soon as the SDK has been
 * imported and initialized — regardless of which caller triggered the load.
 * If the SDK is already up, fires synchronously.
 */
export function onSentryReady(cb: (sentry: SentryModule) => void): void {
  if (readySentry) {
    cb(readySentry)
    return
  }
  readyCallbacks.push(cb)
}

/**
 * Dynamically import + initialize the Sentry browser SDK exactly once.
 * Concurrent callers share the in-flight promise. A failed load resets the
 * cache so a later trigger (next uncaught error, next captureExceptionLazy)
 * re-attempts — one offline moment must not disable crash reporting for the
 * whole session.
 */
export function loadSentry(): Promise<SentryModule> {
  if (!sentryPromise) {
    sentryPromise = import('@sentry/nextjs').then((Sentry) => {
      Sentry.init({
        dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
        // Constant per page load: which address the guard opened (vercel | ewiapp | other). Measures the
        // move off eaglewatch.vercel.app (issue #2087); docs/runbooks/app-host-usage.md. Scope tags reach
        // every event, including ones replayed from the pre-init buffer.
        initialScope: { tags: { app_host: currentAppHost() } },
        sendDefaultPii: true,
        // Queue events in IndexedDB while offline and flush on reconnect —
        // guards file reports from spotty Slow-4G connections; without this,
        // any error thrown while offline is silently lost. Rides the lazy
        // chunk, so it adds nothing to First-Load JS.
        transport: Sentry.makeBrowserOfflineTransport(Sentry.makeFetchTransport),
        // No `integrations` key → Sentry's default integrations apply, which
        // include `globalHandlers` (auto-capture once loaded), `inboundFilters`
        // (applies `ignoreErrors`), and `dedupe`. We deliberately do NOT add
        // `browserTracingIntegration`: client tracing / Web Vitals are
        // collected by @vercel/speed-insights + @vercel/analytics, and the
        // tracing path drags the heaviest Sentry sub-packages into the chunk.
        // No `tracesSampleRate` → tracing off.
        // Patterns + rationale live in ./ignore-errors so they can be unit
        // tested against the real messages observed in Sentry.
        ignoreErrors: BROWSER_IGNORE_ERRORS,
        // Tags (never drops) the EWIAPP-27/28 `$RS` crash as hydration_suspected
        // so it can be read next to the hydration signal (./hydration-signal).
        beforeSend: (event) => tagStreamingRsCrash(event),
      })
      readySentry = Sentry
      for (const cb of readyCallbacks.splice(0)) cb(Sentry)
      attachUserContext(Sentry)
      return Sentry
    })
    // Drop the cached rejection so the next call re-attempts the import.
    // Note: only `sentryPromise` is reset here — any callbacks already queued
    // via onSentryReady() persist across the failed attempt by design and are
    // drained on the first SUCCESSFUL init above, so a load that fails then
    // later succeeds still flushes the buffered errors.
    sentryPromise.catch(() => {
      sentryPromise = null
    })
  }
  return sentryPromise
}

/**
 * Where the scope's user came from. The auth listener below is the authority (it knows signed-in AND signed-out);
 * setSentryUserIdIfUnknown is only a stand-in while the listener has said nothing (a hung auth lock, issue #2206).
 * `generation` is bumped on EVERY listener event, so a caller can tell that something happened since it started a
 * request (see getSentryAuthGeneration). `listenerReported` latches only on an event that carries a user or is
 * SIGNED_OUT; a null INITIAL_SESSION (session load failed) bumps the generation without latching.
 */
let authGeneration = 0
let listenerReported = false
let seededId: string | null = null

/** Opaque token: capture it when a server request STARTS, pass it to setSentryUserIdIfUnknown when the reply settles. */
export function getSentryAuthGeneration(): number {
  return authGeneration
}

/**
 * Tag events with the signed-in user so triage doesn't depend on screenshots.
 * The Supabase client is imported dynamically AFTER init — a static import
 * here would drag @supabase/* into the instrumentation-client entry and back
 * onto every page's First Load.
 */
function attachUserContext(Sentry: SentryModule): void {
  void import('@/lib/supabase/client')
    .then(({ createClient }) => {
      const supabase = createClient()
      // INITIAL_SESSION fires immediately on subscribe (covers the current
      // session); SIGNED_IN / SIGNED_OUT keep the tag fresh afterwards.
      supabase.auth.onAuthStateChange((_event, session) => {
        authGeneration++
        // Only an event that carries a user or says SIGNED_OUT is an authoritative answer. auth-js also emits
        // INITIAL_SESSION with a null session when LOADING the session failed (an expired token whose refresh failed
        // offline), which says nothing about who is signed in: it only bumps the generation, so a server-verified
        // reply for a request started AFTER it can still seed the id (issue #2206).
        if (session?.user || _event === 'SIGNED_OUT') listenerReported = true
        seededId = null
        Sentry.setUser(
          session?.user
            ? { id: session.user.id, email: session.user.email ?? undefined }
            : null
        )
      })
    })
    .catch(() => {
      // User tagging is best-effort — never let it break error reporting.
    })
}

/**
 * Attach a user id to the scope for a caller that learned the account from a server-verified reply while supabase's
 * onAuthStateChange never fired (a hung auth lock, issue #2206). Never loads the SDK (see addBreadcrumbLazy): if it
 * comes up later the id is applied then. The auth listener in attachUserContext stays the authority, signed-out
 * included: once it has reported anything (a user OR sign-out) this never touches the scope again, and a reply whose
 * request started in an earlier auth generation (`startedGeneration`, from getSentryAuthGeneration) is dropped. An id
 * seeded here is replaced by a later verified id, so it cannot stick to the wrong account. Never throws.
 */
export function setSentryUserIdIfUnknown(id: string, startedGeneration?: number): void {
  try {
    if (typeof id !== 'string' || id.trim() === '') return
    onSentryReady((Sentry) => {
      try {
        if (listenerReported) return
        if (startedGeneration !== undefined && startedGeneration !== authGeneration) return
        const current = Sentry.getIsolationScope().getUser()?.id
        // A user somebody else set (not us) is not ours to replace; our own earlier seed is.
        if (current && current !== seededId) return
        Sentry.setUser({ id })
        seededId = id
      } catch {
        // Best-effort — and this callback may run inside loadSentry()'s drain loop (see addBreadcrumbLazy).
      }
    })
  } catch {
    // Swallow — see above.
  }
}

/**
 * An event-level user is KEY-MERGED over the isolation scope's user by the SDK (getCombinedScopeData -> merge(): only
 * keys present in the event user win; an `undefined` value overwrites), so `{ id: A }` alone would ship A's id with
 * the email the auth listener stored for account B. Naming the other identity keys as `undefined` makes the event's
 * user id-only (undefined keys are dropped on serialization). Other contexts keep their original shape.
 */
function withIdOnlyUser<T extends { user?: { id: string } }>(context: T): T {
  if (!context.user) return context
  return {
    ...context,
    user: { id: context.user.id, email: undefined, username: undefined, ip_address: undefined, geo: undefined },
  }
}

/**
 * Ensure Sentry is loaded, then capture an exception. NEVER rejects: if the
 * SDK can't be fetched (offline first visit, blocked network) there is nobody
 * to report to, and throwing from an error path would only cascade.
 */
export async function captureExceptionLazy(
  error: unknown,
  context?: {
    level?: 'info' | 'warning' | 'error'
    tags?: Record<string, string>
    /** Pin Sentry grouping (e.g. one issue for synthetic, tag-broken-down events). */
    fingerprint?: string[]
    /** Structured detail too long or too varied for a tag (tags are facets). */
    extra?: Record<string, unknown>
    /** Event-level user, for callers that know the account when the auth listener below never reported one
     *  (a hung auth lock). `id` ONLY: never an email or a username. */
    user?: { id: string }
  },
): Promise<void> {
  try {
    const Sentry = await loadSentry()
    // Only forward a second argument when there is one — `captureException(e)`
    // and `captureException(e, undefined)` behave identically to Sentry, but
    // keeping the original call shape keeps the existing assertions honest.
    if (context) Sentry.captureException(error, withIdOnlyUser(context))
    else Sentry.captureException(error)
  } catch {
    // Swallow — see above.
  }
}

/**
 * Record a warning breadcrumb (e.g. a rejected server action) on the Sentry
 * trail WITHOUT forcing the SDK to load. Unlike captureExceptionLazy this never
 * calls loadSentry(): pulling the ~50 kB SDK in because a click failed would
 * undo the First-Load budget PR11 bought. The breadcrumb is queued via
 * onSentryReady and attached once the SDK comes up for another reason (idle
 * callback, first uncaught error, a captureExceptionLazy crash path) — the
 * moment it is most useful, as the trail leading to that crash. The timestamp
 * is captured here, at call time, so a late flush keeps the real ordering.
 *
 * No PII: `message` must be a static label (e.g. 'gm-tracker:mark-returned'),
 * never user input, ids or error text. NEVER throws — it runs on error paths.
 */
export function addBreadcrumbLazy(category: string, message: string): void {
  try {
    const timestamp = Date.now() / 1000
    onSentryReady((Sentry) => {
      try {
        Sentry.addBreadcrumb({ category, message, level: 'warning', timestamp })
      } catch {
        // Best-effort — and this callback may run inside loadSentry()'s drain
        // loop, where a throw would break SDK init for every other caller.
      }
    })
  } catch {
    // Swallow — see above.
  }
}
