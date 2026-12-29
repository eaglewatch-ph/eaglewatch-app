// lib/use-url-params.ts
//
// Shared writer for URL-backed filter state.
//
// THE PROBLEM. Every filter control on a list page builds its next URL from
// `useSearchParams()`. That hook does not update when you call
// `router.replace()` — it updates when the RSC payload for that navigation
// LANDS, which on a heavy page is seconds later. So a control used inside that
// window reads pre-change params and writes a URL with the earlier change
// missing. Measured on Detachments (638 rows): type a search, click a trouble
// chip ~0.5s later, and the search is silently gone from the URL — while the
// search box still shows the text, because its prop never changed. The page is
// then filtered by something other than what the UI displays.
//
// It is not specific to search: any two controls used inside one round-trip
// clobber each other, and the later one always wins. Sort + filter, chip +
// dropdown, per-page + anything.
//
// THE FIX. Keep an optimistic copy of what the URL is *becoming* and build
// subsequent writes from that instead of from the lagging hook. The copy lives
// at module scope, not in a ref, because the controls that clobber each other
// are sibling components (`DetachmentsClient` and `DetachmentSecondaryFilters`
// each own their own writer) — a per-component ref would not be shared, which
// is the whole bug.
//
// Reconciliation, once the URL moves:
//   - it matches the latest value we pushed  → landed, drop the optimistic copy
//   - it matches an earlier value we pushed  → an intermediate navigation
//     landed while later ones are still in flight; keep the copy
//   - it matches the value we started from   → still in flight; keep the copy
//   - anything else (Back, a link, a saved   → the user went somewhere we did
//     view)                                    not send them; drop the copy
//
// SSR: module state is shared across requests on the server, so the optimistic
// copy is ignored unless we're in the browser. Writes only ever happen in event
// handlers, which are client-only anyway.
//
// SHALLOW WRITES (`{ shallow: true }`). `router.push`/`replace` are real App
// Router navigations: on a `force-dynamic` page Next only moves the address bar
// once the new RSC payload lands, because the reducer sets `canonicalUrl` inside
// the flight response's `.then`. For a param the SERVER never reads, that whole
// round-trip buys nothing and the URL lags arbitrarily far behind the UI —
// measured on UIR Statistics, where `?view=` never arrived within 20s under CI
// load while the panel it describes had rendered instantly from local state
// (e2e/uir-stats.spec.ts:43, red on every nightly since 2026-09-07). A shallow
// write uses the native History API, which Next syncs into `useSearchParams`
// WITHOUT a navigation, so the URL moves in the same frame and stays shareable.
//
// ONE EXCEPTION: while a navigating write from this burst is still in flight, a
// shallow request navigates instead — Next 16.4.3 would otherwise discard the
// pending navigation. See `shouldUpgradeShallow`.
//
// Use it ONLY for params no server component reads. A param that changes what
// the server returns must navigate, or the page keeps rendering the old data.
// `npm run lint:shallow-params` enforces that split in both directions.
//
// Shallow writes go through THIS hook rather than a local `history.pushState`
// helper so they share the optimistic copy above: a shallow write interleaved
// with an in-flight navigating write must build on what the URL is *becoming*,
// or the two clobber each other — exactly the bug this module exists to fix.

'use client'

import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useCallback, useEffect } from 'react'

type Optimistic = {
  pathname: string
  /** The URL query we started from, before the first in-flight write. */
  from: string
  /** The most recent query we pushed. */
  latest: string
  /** Every query we pushed in this burst, so an intermediate landing is recognised. */
  pushed: Set<string>
  /** A navigating (router) write in this burst has not landed yet. */
  navigating: boolean
}

let optimistic: Optimistic | null = null

const writeListeners = new Set<(next: URLSearchParams) => void>()

/** Hear every write as it is made: `useSearchParams()` shows a navigating one only once it lands. */
export function subscribeUrlWrites(listener: (next: URLSearchParams) => void): () => void {
  writeListeners.add(listener)
  return () => { writeListeners.delete(listener) }
}

/** Exported for tests — module state outlives a single render tree. */
export function __resetUrlParamsOptimistic(): void {
  optimistic = null
}

/**
 * The query the address bar holds RIGHT NOW. A shallow write moves `window.location` synchronously (native History
 * API) but `useSearchParams()` only catches up on a later render, and another hook instance can clear `optimistic`
 * first (its effect saw the landed value) while THIS instance still holds the pre-write closure. Building a write from
 * that closure would drop the shallow param. Navigating writes (router.push/replace) do not move the location until
 * their payload lands, so for them live === closure and `optimistic` still covers the in-flight window. Falls back to
 * the hook value when the path differs (basePath / encoding) or outside the browser.
 */
function liveQuery(url: string, pathname: string): string {
  if (typeof window === 'undefined' || window.location.pathname !== pathname) return url
  return new URLSearchParams(window.location.search).toString()
}

function resolve(url: string, pathname: string): string {
  if (typeof window === 'undefined') return url
  const o = optimistic
  if (!o || o.pathname !== pathname) return url
  if (url === o.latest) return url
  if (o.pushed.has(url) || url === o.from) return o.latest
  return url
}

/**
 * A shallow write is `history.replaceState`, which Next 16.4.3's patched History
 * API turns into ACTION_RESTORE — and the app-router instance marks any pending
 * ACTION_NAVIGATE **discarded** when that happens. So a filter click / page
 * change landing while a server-read navigation (?from/?to/?as) is still in
 * flight would throw the navigation away: URL says the new range, the page
 * shows the old data. While a navigating write is pending we therefore
 * NAVIGATE instead, to the full optimistic query (which already carries the
 * pending change) — the newer navigation supersedes the old one with both
 * changes. Outside that window shallow stays shallow (free).
 */
export function shouldUpgradeShallow(s: {
  shallow: boolean
  pathname: string
  pending: { pathname: string; navigating: boolean } | null
}): boolean {
  return s.shallow && !!s.pending && s.pending.pathname === s.pathname && s.pending.navigating
}

export function useUrlParams() {
  const params = useSearchParams()
  const pathname = usePathname()
  const router = useRouter()
  const url = params.toString()

  // Drop the optimistic copy once it can no longer be needed. Kept out of
  // `read`/`write` so neither mutates module state during render.
  useEffect(() => {
    const o = optimistic
    if (!o) return
    if (o.pathname !== pathname) { optimistic = null; return }
    if (url === o.latest) { optimistic = null; return }
    if (!o.pushed.has(url) && url !== o.from) optimistic = null
  }, [url, pathname])

  /** The query as it will be once everything in flight has landed. */
  const readParams = useCallback(
    () => new URLSearchParams(resolve(url, pathname)),
    [url, pathname],
  )

  /** Mutate that query and navigate to it (or, with `shallow`, just write it). `scroll` (default off) returns a navigation to the top. */
  const writeParams = useCallback(
    (mutate: (sp: URLSearchParams) => void, opts?: { push?: boolean; shallow?: boolean; scroll?: boolean }) => {
      const live = liveQuery(url, pathname)
      const sp = new URLSearchParams(resolve(live, pathname))
      mutate(sp)
      const next = sp.toString()
      const carry = optimistic && optimistic.pathname === pathname ? optimistic : null
      const upgrade = shouldUpgradeShallow({ shallow: !!opts?.shallow, pathname, pending: carry })
      const navigates = !opts?.shallow || upgrade
      optimistic = {
        pathname,
        from: carry?.from ?? live,
        latest: next,
        pushed: new Set(carry ? [...carry.pushed, next] : [next]),
        // A no-op navigating write (query unchanged) fires no new request; counting it
        // would leave `navigating` stuck true and needlessly upgrade later shallow writes.
        navigating: (carry?.navigating ?? false) || (navigates && next !== (carry?.latest ?? live)),
      }
      for (const listener of writeListeners) listener(new URLSearchParams(next))
      const href = next ? `${pathname}?${next}` : pathname
      // Native History API — no navigation, no RSC round-trip. Next patches
      // pushState/replaceState and syncs useSearchParams from them, so the
      // optimistic copy above reconciles on the very next render instead of
      // waiting for a payload. Back/Forward still fire `popstate`, which is
      // what both stats dashboards already listen on to restore their panel.
      if (!navigates) {
        if (opts?.push) window.history.pushState(null, '', href)
        else window.history.replaceState(null, '', href)
        return
      }
      const scroll = opts?.scroll ?? false
      if (opts?.push) router.push(href, { scroll })
      else router.replace(href, { scroll })
    },
    [url, pathname, router],
  )

  /** An href for a plain <Link>, built from the same pending-aware query. */
  const hrefWith = useCallback(
    (mutate: (sp: URLSearchParams) => void) => {
      const sp = new URLSearchParams(resolve(url, pathname))
      mutate(sp)
      const next = sp.toString()
      return next ? `${pathname}?${next}` : pathname
    },
    [url, pathname],
  )

  return { readParams, writeParams, hrefWith }
}
