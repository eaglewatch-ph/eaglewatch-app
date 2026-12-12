'use client'

// Unsaved-changes guard for the IDOF entry form. While `dirty` it covers the three
// ways out of the page:
//   (a) beforeunload   — reload / close tab / typed URL (the browser's own prompt);
//   (b) in-app links   — a capture-phase document click listener that stops the
//                        click and asks first (breadcrumbs, sidebar, Cancel, ...);
//   (c) browser Back   — a one-entry history guard.
//
// Back-guard state machine (`mode`):
//   off      clean; nothing is installed and history is untouched.
//   armed    dirty; ONE guard entry sits on top of the form's entry. It is a copy of
//            the current URL AND of `history.state` (captured when arming, so a guard is
//            never pushed with a null state, which Next ignores on Back), so Next's
//            internal state (`__NA`, tree) survives. On any popstate we IMMEDIATELY push
//            the guard again (protection never lapses), then open the prompt unless it
//            is already open (repeated Back keeps one dialog).
//   leaving  every listener ignores events: set by Discard and for the duration of a
//            submit. Discard goes back past the guard AND the form entry (go(-2));
//            a failed submit calls resume() to return to `armed`.
//
// Discard must always actually leave, or protection would be off on a dirty form:
//   - Back + Discard: go(-2) is a no-op when there is no earlier entry (a fresh tab holds
//     only [form, guard]), and can land on a copy of the form itself. A timer (and the
//     traversal's own popstate) checks the URL is still the form's and, if so, sends the
//     user to `fallbackHref` (the detachment page) instead. A popstate that lands off the
//     form's URL means the traversal worked: the check is cancelled for good.
//   - link Discard whose href is the current route: router.push would be a no-op, so the
//     guard simply stays armed.
// A Discard that left a still-mounted dirty form behind (Next keeps the instance) can show it
// again (Forward, or Back after a link Discard) with its edits and `dirty` unchanged, so the
// arming effect never re-runs: a popstate onto the form's own route (not mid-submit) re-arms.
//
// No residue above the guard (#1609, #1612). History while armed is [prev, form, guard]:
//   - link Discard REPLACES the guard entry with the destination ([prev, form, dest]) via
//     `replace`, instead of pushing on top of it; Back from dest then shows the form once.
//     Push (`navigate`) remains the fallback when no guard entry is on top.
//   - a successful save is a server-action redirect, which pushes. `historyMode()` tells the
//     form whether the guard entry is on top ('replace') so it can ask the action to redirect
//     with RedirectType.replace. Accepted edge: a Back pressed mid-save already consumed the
//     guard entry, so that replace swaps the form's OWN entry for the destination; the form
//     was being left anyway and the entry before it is untouched.
//   - a same-page fragment link (the #main-content skip link) clicked while armed is handled
//     here: preventDefault, replaceState the hash onto the CURRENT entry (state kept, no new
//     entry), then scroll/focus the target as the browser would. History stays
//     [earlier, form, guard#hash], so Back lands on the form entry (a real Back -> prompt) and
//     Discard's go(-2) reaches `earlier`. (No hashchange is dispatched: the only listener in the
//     app is UsersTabs, on another page.)
//   - backstop: a fragment popstate with a null state (a hash typed in the URL bar) is ignored in
//     EVERY mode, before the leaving branch, so it can neither open the prompt nor re-arm and
//     push a guard entry while a Discard navigation is in flight.

import { useCallback, useEffect, useRef, useState } from 'react'

type Mode = 'off' | 'armed' | 'leaving'
type Pending = { kind: 'link'; href: string } | { kind: 'back' }

interface Options {
  dirty: boolean
  /** Client-side navigation (router.push). */
  navigate: (href: string) => void
  /** Client-side navigation that replaces the current entry (router.replace). */
  replace: (href: string) => void
  /** Safe destination when Discard (Back) cannot go back: the form's own Cancel target. */
  fallbackHref: string
}

export interface UnsavedChangesGuard {
  /** Whether the "Discard your changes?" prompt is open. */
  promptOpen: boolean
  /** Wire to the dialog's onOpenChange: closing it is "Stay". */
  onPromptOpenChange: (open: boolean) => void
  /** Wire to the dialog's confirm: leave and drop the edits. */
  discard: () => void
  /**
   * 'replace' when the guard entry is on top of history (armed), so a redirect after a successful
   * save should replace it; 'push' otherwise. Read BEFORE suspend().
   */
  historyMode: () => 'replace' | 'push'
  /** Call when a submit starts: no prompt may fire while the save is in flight. */
  suspend: () => void
  /** Call when the save came back without redirecting (an error): protection returns. */
  resume: () => void
}

/** The same-origin URL of a plain left-click on an anchor, or null to let the click through. */
function clickedUrl(e: MouseEvent): URL | null {
  if (e.defaultPrevented || e.button !== 0) return null
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return null
  const el = e.target instanceof Element ? e.target.closest('a[href]') : null
  if (!(el instanceof HTMLAnchorElement)) return null
  if (el.target && el.target !== '_self') return null
  if (el.hasAttribute('download')) return null
  let url: URL
  try { url = new URL(el.href, window.location.href) } catch { return null }
  return url.origin === window.location.origin ? url : null
}

/** Same page (path + search), with a fragment: the browser would only scroll, not navigate. */
function isFragmentLink(url: URL): boolean {
  const here = window.location
  return url.hash !== '' && url.pathname === here.pathname && url.search === here.search
}

/** What the browser does after a fragment navigation: scroll to the target and focus it when focusable. */
function revealFragment(hash: string) {
  let id = hash.slice(1)
  try { id = decodeURIComponent(id) } catch { /* keep the raw fragment */ }
  const el = document.getElementById(id) ?? document.getElementsByName(id)[0] ?? null
  if (!el) {
    if (id.toLowerCase() === 'top') window.scrollTo(0, 0)
    return
  }
  el.scrollIntoView?.()
  if (el instanceof HTMLElement && el.matches('[tabindex], a[href], button, input, select, textarea, summary, [contenteditable]')) {
    el.focus({ preventScroll: true })
  }
}

/** How long to wait for a Back traversal to move off the form before using the fallback. */
const LEAVE_CHECK_MS = 300

function routeOf(href: string): string | null {
  try {
    const u = new URL(href, window.location.href)
    return u.origin === window.location.origin ? u.pathname + u.search : null
  } catch { return null }
}

export function useUnsavedChangesGuard({ dirty, navigate, replace, fallbackHref }: Options): UnsavedChangesGuard {
  const [pending, setPending] = useState<Pending | null>(null)
  const modeRef = useRef<Mode>('off')
  const pendingRef = useRef<Pending | null>(null)
  const guardOnTopRef = useRef(false)
  const submittingRef = useRef(false)
  const navigateRef = useRef(navigate)
  useEffect(() => { navigateRef.current = navigate }, [navigate])
  const replaceRef = useRef(replace)
  useEffect(() => { replaceRef.current = replace }, [replace])
  const formStateRef = useRef<unknown>(null) // the form entry's history.state, copied onto every guard entry
  const fallbackRef = useRef(fallbackHref)
  useEffect(() => { fallbackRef.current = fallbackHref }, [fallbackHref])
  const lastHrefRef = useRef('')
  const formRouteRef = useRef('') // the form's own pathname+search, for re-arming
  const leaveRouteRef = useRef<string | null>(null) // set while a Back-Discard traversal is in flight
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearLeaveTimer = useCallback(() => {
    if (leaveTimerRef.current !== null) { clearTimeout(leaveTimerRef.current); leaveTimerRef.current = null }
  }, [])
  // Still on the form's URL after a Back-Discard: the traversal went nowhere, so go somewhere safe.
  const scheduleLeaveCheck = useCallback(() => {
    clearLeaveTimer()
    leaveTimerRef.current = setTimeout(() => {
      leaveTimerRef.current = null
      const route = leaveRouteRef.current
      leaveRouteRef.current = null
      if (route !== null && window.location.pathname + window.location.search === route) {
        navigateRef.current(fallbackRef.current)
      }
    }, LEAVE_CHECK_MS)
  }, [clearLeaveTimer])
  // Unmounting means the user did leave: nothing left to check.
  useEffect(() => clearLeaveTimer, [clearLeaveTimer])

  const openPrompt = useCallback((p: Pending) => {
    // A second Back / click while the dialog is open keeps the one dialog.
    if (pendingRef.current) return
    pendingRef.current = p
    setPending(p)
  }, [])
  const closePrompt = useCallback(() => {
    pendingRef.current = null
    setPending(null)
  }, [])

  const pushGuard = useCallback(() => {
    // Never a null state: Next ignores null-state entries on Back.
    const state = window.history.state ?? formStateRef.current
    if (window.history.state != null) formStateRef.current = window.history.state
    window.history.pushState(state, '', window.location.href)
    guardOnTopRef.current = true
  }, [])

  // The form went clean while still mounted (a save in place, a discard, an edit typed back): the guard
  // entry is residue now, so consume it with one history.back() and swallow that traversal's popstate
  // (the listener below is registered before the dirty effect's, so it runs first). Without this the next
  // edit would not push a fresh guard and Back would leave the page unasked. Unmount is untouched: the
  // body only runs on a dirty -> clean change, never from a cleanup.
  const wasDirtyRef = useRef(false)
  const consumingRef = useRef(false)
  // The traversal makes the browser restore the form entry's saved scroll (the first edit's), so the page
  // would jump on Save / Discard: keep where the user is and put it back, now and on the next frame.
  const scrollRef = useRef<{ x: number; y: number } | null>(null)
  useEffect(() => {
    let frame = 0
    const onConsumed = (e: PopStateEvent) => {
      if (!consumingRef.current) return
      consumingRef.current = false
      lastHrefRef.current = window.location.href
      e.stopImmediatePropagation()
      const keep = scrollRef.current
      scrollRef.current = null
      if (!keep) return
      window.scrollTo(keep.x, keep.y)
      frame = window.requestAnimationFrame(() => window.scrollTo(keep.x, keep.y))
    }
    window.addEventListener('popstate', onConsumed)
    return () => {
      window.removeEventListener('popstate', onConsumed)
      window.cancelAnimationFrame(frame)
    }
  }, [])
  useEffect(() => {
    const wasDirty = wasDirtyRef.current
    wasDirtyRef.current = dirty
    if (dirty || !wasDirty || !guardOnTopRef.current) return
    guardOnTopRef.current = false
    if (leaveRouteRef.current !== null) return // a Back-Discard traversal is already leaving
    consumingRef.current = true
    scrollRef.current = { x: window.scrollX, y: window.scrollY }
    window.history.back()
  }, [dirty])

  useEffect(() => {
    if (!dirty) return
    modeRef.current = submittingRef.current ? 'leaving' : 'armed'
    if (window.history.state != null) formStateRef.current = window.history.state
    if (!guardOnTopRef.current) pushGuard()
    lastHrefRef.current = window.location.href
    formRouteRef.current = window.location.pathname + window.location.search

    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (modeRef.current !== 'armed') return
      e.preventDefault()
      e.returnValue = ''
    }
    const onClick = (e: MouseEvent) => {
      if (modeRef.current !== 'armed') return
      const url = clickedUrl(e)
      if (!url) return
      if (isFragmentLink(url)) {
        // Skip link & co: the browser would push a null-state entry above the guard. Put the hash on the
        // current entry instead (state kept), then do the rest of what it would. Not stopped from
        // propagating: a default-prevented click is skipped by Next's <Link>.
        e.preventDefault()
        window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
        lastHrefRef.current = window.location.href
        revealFragment(url.hash)
        return
      }
      const href = url.pathname + url.search + url.hash
      e.preventDefault()
      e.stopImmediatePropagation() // keep Next's <Link> handler from navigating anyway
      openPrompt({ kind: 'link', href })
    }
    const onPopState = (e: PopStateEvent) => {
      const prev = new URL(lastHrefRef.current, window.location.href)
      lastHrefRef.current = window.location.href
      // Same-page fragment navigation typed in the URL bar: only the hash changed and the new entry
      // has no state. Not a Back, in ANY mode: it must not open the prompt, and during a Discard
      // navigation it must not re-arm and push a guard entry. (A real Back onto the guard copy
      // carries the copied state.)
      const here = window.location
      if (e.state == null && prev.pathname === here.pathname && prev.search === here.search && prev.hash !== here.hash) return
      if (modeRef.current !== 'armed') {
        if (modeRef.current === 'leaving') {
          guardOnTopRef.current = false
          // A Back-Discard traversal arrived: off the form's URL it succeeded (no fallback, even if
          // the user returns to the form before the timer); still on it, fall back soon.
          if (leaveRouteRef.current !== null) {
            if (window.location.pathname + window.location.search !== leaveRouteRef.current) {
              leaveRouteRef.current = null
              clearLeaveTimer()
            } else { scheduleLeaveCheck(); return }
          }
          // No traversal pending and the still-mounted dirty form is shown again: protect it.
          if (!submittingRef.current && window.location.pathname + window.location.search === formRouteRef.current) {
            modeRef.current = 'armed'
            pushGuard()
          }
        }
        return
      }
      pushGuard() // synchronously, before the dialog
      openPrompt({ kind: 'back' })
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    document.addEventListener('click', onClick, true)
    window.addEventListener('popstate', onPopState)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      document.removeEventListener('click', onClick, true)
      window.removeEventListener('popstate', onPopState)
      modeRef.current = 'off'
    }
  }, [dirty, openPrompt, pushGuard, scheduleLeaveCheck, clearLeaveTimer])

  const discard = useCallback(() => {
    const p = pendingRef.current
    closePrompt()
    if (!p) return
    if (p.kind === 'link') {
      // Navigating to the page we are already on does nothing: stay (armed) rather than
      // leave a dirty form unprotected.
      if (routeOf(p.href) === window.location.pathname + window.location.search) return
      modeRef.current = 'leaving'
      if (guardOnTopRef.current) {
        // Replace the guard entry with the destination: [prev, form, dest], not [prev, form, guard, dest].
        guardOnTopRef.current = false
        replaceRef.current(p.href)
      } else {
        navigateRef.current(p.href)
      }
      return
    }
    modeRef.current = 'leaving'
    leaveRouteRef.current = window.location.pathname + window.location.search
    window.history.go(-2) // past the guard entry and the form's own entry
    scheduleLeaveCheck() // no earlier entry => go(-2) is a no-op and no popstate comes
  }, [closePrompt, scheduleLeaveCheck])

  const onPromptOpenChange = useCallback((open: boolean) => {
    if (!open) closePrompt() // Stay: the guard stays armed
  }, [closePrompt])

  const historyMode = useCallback((): 'replace' | 'push' => (
    modeRef.current === 'armed' && guardOnTopRef.current ? 'replace' : 'push'
  ), [])

  const suspend = useCallback(() => {
    submittingRef.current = true
    if (modeRef.current === 'armed') modeRef.current = 'leaving'
  }, [])

  const resume = useCallback(() => {
    if (!submittingRef.current) return
    submittingRef.current = false
    if (modeRef.current !== 'leaving') return // clean / unmounted: nothing to restore
    modeRef.current = 'armed'
    // A Back pressed mid-save was ignored and consumed the guard entry: put it back.
    if (!guardOnTopRef.current) pushGuard()
  }, [pushGuard])

  return { promptOpen: pending !== null, onPromptOpenChange, discard, historyMode, suspend, resume }
}
