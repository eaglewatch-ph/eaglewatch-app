'use client'

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { toast } from 'sonner'
import { SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { PAGE_REFUSAL, Refusal } from '@/components/offline/ShellOwnerGate'
import { isSigningOutHere } from '@/lib/offline/notices'
import { isOnline } from '@/lib/offline/use-online-status'
import { readStorage, removeStorage, writeStorage } from '@/lib/safe-storage'
import { createClient } from '@/lib/supabase/client'
import { PAGE_COVER_ATTR } from '@/lib/auth/page-cover'

export const SESSION_EXPIRY_TOAST_ID = 'session-expiry-signed-out'
// sessionStorage marker "<owner>><seen user>" of the one reload already spent on a mismatch, so a page that still renders
// for the owner after the reload cannot loop. ONE-SHOT: read into a ref and removed from storage when the guard first
// mounts, so it only suppresses a second reload inside the document the first reload produced; a later genuine swap, in
// a document that did not start from a spent reload, reloads again.
export const SESSION_GUARD_RELOAD_KEY = 'ew:session-guard-reload'

// Mounts once at the dashboard layout. Subscribes to the supabase auth-state
// stream and, when the session ends mid-session (impersonation time-limit,
// sign-out in another tab, refresh-token expiry, the server clearing a revoked
// session's cookie), shows ONE persistent signed-out note with a "Sign in"
// action that opens /login in a NEW tab. It never navigates this tab: the page
// stays put, so a report being typed is not lost (#2034; owner decision: every
// page stays put and shows the signed-out note, the same wording and new-tab
// sign-in as SignedOutCard). When the session comes back (signed in again from
// the other tab) the note is dismissed and the guard re-arms, so a later lapse
// warns again. If the session that comes back is a DIFFERENT user's (shared phone),
// the tab is reloaded instead, so the first user's page does not outlive their sign-out.
// "The first user" is the one the SERVER rendered this page for (the `userId` prop, the layout's auth user), never
// inferred from the first browser event: INITIAL_SESSION can carry no session, and the first user to sign in after
// that would then be taken for the owner. Impersonation start/stop swaps the auth cookies and re-renders the layout
// with the new id, so the prop is followed, not frozen at mount.
// The mismatch is one state machine (owner A = the prop, seen B = the session user, both non-null, B !== A):
//   online, no marker        write the marker, reload once;
//   online, marker at mount  the reload did not help: do NOT reload again, COVER the page;
//   offline                  never reload now (a reload can drop photos not yet in a draft and the service worker only
//                            serves the cached shell back): COVER the page and remember the pair as pending; the window
//                            'online' event then runs the two online cases above once;
//   same user A              the cover and any pending pair are dropped (and the note dismissed).
// The cover is a full-viewport blocking dialog that hides the previous user's page (the layout's children carry no owner
// gate; ShellOwnerGate covers only the cold-open forms). It always goes up on a mismatch, also where that gate's refusal
// is already on the page: the gate replaces only the form, the shell around it still belongs to the previous user. The
// online reload covers first too, so a browser leave-prompt that cancels it leaves the page covered, not live.
// When the foreign session itself ends (SIGNED_OUT) the pending pair is dropped: nobody is signed in to reload for.
//
// A deliberate sign-out in THIS tab is not a lapse: the sign-out control ends on
// /login by itself, so the guard stays quiet while its sign-out latch is set.
export default function SessionExpiryGuard({ userId }: { userId: string | null }) {
  // Guards against the listener firing twice during Strict Mode mount /
  // remount cycles or on initial state replay. We only want ONE toast per real
  // signout event; a returning session resets it.
  const handledRef = useRef(false)
  // Skip the initial INITIAL_SESSION event Supabase fires on subscribe —
  // it can carry session=null on first render before cookies hydrate,
  // and we don't want a spurious note in that window.
  const armedRef = useRef(false)
  // The user this page was rendered for. A session that returns for a DIFFERENT user (shared phone) must not reuse this
  // page: it still shows the first user's server-rendered data. Kept in a ref so the subscription (mounted once) always
  // compares against the current prop.
  const ownerIdRef = useRef<string | null>(userId)
  ownerIdRef.current = userId
  // The pair whose reload this document already spent (the marker found at mount, or written by this document).
  const spentPairRef = useRef<string | null>(null)
  // Read the marker once per component instance: Strict Mode re-runs the effect and must not lose it.
  const markerReadRef = useRef(false)
  // An offline mismatch waiting for the signal to return.
  const pendingPairRef = useRef<{ ownerId: string; seenUserId: string } | null>(null)
  const [covered, setCovered] = useState(false)

  useEffect(() => {
    if (!markerReadRef.current) {
      markerReadRef.current = true
      spentPairRef.current = readStorage(SESSION_GUARD_RELOAD_KEY, 'session')
      removeStorage(SESSION_GUARD_RELOAD_KEY, 'session')
    }

    // Online: reload once per pair, unless this document already came from that reload; then cover the page instead.
    const resolveMismatch = (ownerId: string, seenUserId: string) => {
      pendingPairRef.current = null
      const pair = `${ownerId}>${seenUserId}`
      if (spentPairRef.current === pair) {
        setCovered(true)
        return
      }
      spentPairRef.current = pair
      // If storage is denied the marker is dropped and the reload still happens: online, a reload renders the new user.
      writeStorage(SESSION_GUARD_RELOAD_KEY, pair, 'session')
      // Cover first: invisible when the reload goes through, and when a beforeunload prompt cancels it (Stay) the previous
      // user's page is not left live under the new session.
      setCovered(true)
      window.location.reload()
    }
    const onOnline = () => {
      const pending = pendingPairRef.current
      if (!pending || pending.ownerId !== ownerIdRef.current) return
      resolveMismatch(pending.ownerId, pending.seenUserId)
    }
    window.addEventListener('online', onOnline)

    const supabase = createClient()
    // Mark armed after the next microtask so we ignore the immediate
    // INITIAL_SESSION replay.
    const armTimer = setTimeout(() => { armedRef.current = true }, 0)

    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      const seenUserId = session?.user?.id ?? null
      const ownerId = ownerIdRef.current
      if (!armedRef.current) return
      // Back in: signed in from another tab (SIGNED_IN) or the token refreshed. Clear the note and re-arm, unless the
      // session belongs to someone else: then the first user's page must never be left live under the new session (the
      // note, if showing, stays up until the document is replaced).
      if ((event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') && session) {
        if (ownerId && seenUserId && seenUserId !== ownerId) {
          if (isOnline()) {
            resolveMismatch(ownerId, seenUserId)
          } else {
            pendingPairRef.current = { ownerId, seenUserId }
            setCovered(true)
          }
          return
        }
        // The owner's own session again: nothing is foreign any more.
        pendingPairRef.current = null
        setCovered(false)
        if (handledRef.current) {
          toast.dismiss(SESSION_EXPIRY_TOAST_ID)
          handledRef.current = false
        }
        return
      }
      const lapsed =
        event === 'SIGNED_OUT'
        || (event === 'TOKEN_REFRESHED' && !session)
      // The foreign session ended before the signal came back: there is no session to reload for any more, and a reload
      // would only throw away a page that stays put. Dropped before any early return below, so it also runs when the
      // note already shows or the sign-out is this tab's own. The cover stays.
      if (lapsed) pendingPairRef.current = null
      if (handledRef.current) return
      // SIGNED_OUT is the canonical event. We also defensively handle
      // TOKEN_REFRESHED-with-null which can fire when the refresh token
      // itself is rejected (the surface symptom of impersonation
      // time-limit hits).
      if (!lapsed) return
      if (isSigningOutHere()) return
      handledRef.current = true
      // duration Infinity: it stays until the session returns or the user closes it. The action preventDefaults sonner's
      // close-on-action, so the note survives while the user signs in over in the other tab. `noopener`: the new tab gets
      // no handle on this one.
      toast.error(SIGNED_OUT_NOTE, {
        id: SESSION_EXPIRY_TOAST_ID,
        duration: Infinity,
        closeButton: true,
        action: {
          label: 'Sign in',
          onClick: (e) => {
            e.preventDefault()
            window.open('/login', '_blank', 'noopener')
          },
        },
      })
    })

    return () => {
      window.removeEventListener('online', onOnline)
      pendingPairRef.current = null
      clearTimeout(armTimer)
      sub.subscription.unsubscribe()
      if (handledRef.current) {
        toast.dismiss(SESSION_EXPIRY_TOAST_ID)
        handledRef.current = false
      }
    }
  }, [])

  return covered ? <AccountMismatchCover /> : null
}

// The blocking cover: a modal dialog over the whole viewport, so the previous user's page can be neither read nor used.
// It is portalled to document.body and every OTHER body child is made inert while it is up (a MutationObserver
// catches children added later), so portalled layers of the page, such as an open Radix dialog or sheet, are blocked too:
// not clickable, not focusable, and their focus trap has nothing left to pull focus back to. Inert also removes them from the
// accessibility tree, so the cover never writes aria-hidden on page nodes: that attribute belongs to Radix (its helper sets
// and removes it as dialogs open and close), and restoring a saved copy would resurrect a stale value. It only strips the
// aria-hidden Radix puts on the cover itself, and removes inert only from the elements it made inert (one already inert stays so). Radix sets body
// pointer-events:none for its own modal, so the cover opts back in with pointer-events-auto. Focus moves into the cover and is
// pulled back if it strays; that handler is re-entrancy guarded so it can never ping-pong with another focus trap. It goes up
// even where ShellOwnerGate already refuses: the gate replaces only the form, while the shell around it (navigation, header)
// still belongs to the previous user. The signed-out note (toaster) sits in the page and so is inert too: the cover carries
// its own Sign in. Keys pressed while it is up are stopped at the window in the capture phase (not default-prevented, so Tab
// and Enter/Space on Sign in still work), so Escape cannot close the previous user's dialog under the cover.
// Page handlers on window in the capture phase registered BEFORE the cover cannot be stopped from here (same target), so they
// ask isPageCovered() and stand down (AmendDialog, CellBulkBar, lazy-dialog). Pointer presses (pointer/mouse/touch down and up) and
// focusin/focusout are stopped at the cover node so Radix's dismiss-on-outside-press / focus-outside and the app's click-outside
// handlers never see them.
// The cover's z-index MUST stay above every page layer (Sonner's toaster is 999999999, the detachment map and ImportDialog
// z-[2000]): a higher layer would paint over the refusal and leave the previous user's data readable. Pinned by a test.
const SKIP_INERT_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'NOSCRIPT'])
const PRESS_EVENTS = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'focusin', 'focusout'] as const
function AccountMismatchCover() {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const node = ref.current
    if (!node) return
    // Body children the cover itself made inert. Elements already inert are left alone (and stay inert afterwards).
    const blocked = new Set<Element>()
    const blockOthers = () => {
      if (node.hasAttribute('aria-hidden')) node.removeAttribute('aria-hidden')
      for (const el of Array.from(document.body.children)) {
        if (el === node || blocked.has(el) || SKIP_INERT_TAGS.has(el.tagName) || el.hasAttribute('inert')) continue
        blocked.add(el)
        el.setAttribute('inert', '')
      }
    }
    blockOthers()
    const observer = new MutationObserver(blockOthers)
    observer.observe(document.body, { childList: true })
    observer.observe(node, { attributes: true, attributeFilter: ['aria-hidden'] })
    // Presses and focus events on the cover would bubble to document, where Radix's DismissableLayer (pointerdown, the click
    // it waits for after a touch, and focus-outside for a NON-modal layer such as a Popover) and the app's click-outside
    // handlers (mousedown / pointerdown) close the previous user's dialog, picker, popover or menu. Stopped at the cover node
    // itself with native listeners, registered BEFORE the first node.focus() below. NOT click: React delivers the Sign in
    // onClick through its delegated listener on the portal container (document.body), above this node. The focus-keeping
    // handler below only cares about focus landing OUTSIDE the cover, which never passes through this node.
    const stopPress = (e: Event) => { e.stopPropagation() }
    for (const t of PRESS_EVENTS) node.addEventListener(t, stopPress)
    node.focus()
    let refocusing = false
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null
      if (refocusing || !target || node.contains(target)) return
      refocusing = true
      try { node.focus() } finally { refocusing = false }
    }
    document.addEventListener('focusin', onFocusIn)
    // Capture phase on window runs before any page listener on document or below (Radix's Escape handler is on document,
    // capture). stopImmediatePropagation also silences window-capture listeners registered AFTER this one; those
    // registered BEFORE it still run, so each such page handler checks isPageCovered() (lib/auth/page-cover.ts).
    const stopKey = (e: KeyboardEvent) => { e.stopImmediatePropagation() }
    // page-cover-ok: this IS the cover's own key blocker, so it cannot stand down for itself
    window.addEventListener('keydown', stopKey, true)
    // page-cover-ok: this IS the cover's own key blocker, so it cannot stand down for itself
    window.addEventListener('keyup', stopKey, true)
    // page-cover-ok: this IS the cover's own key blocker, so it cannot stand down for itself
    window.addEventListener('keypress', stopKey, true)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      window.removeEventListener('keydown', stopKey, true)
      window.removeEventListener('keyup', stopKey, true)
      window.removeEventListener('keypress', stopKey, true)
      for (const t of PRESS_EVENTS) node.removeEventListener(t, stopPress)
      observer.disconnect()
      for (const el of blocked) el.removeAttribute('inert')
    }
  }, [])
  return createPortal(
    <div
      ref={ref}
      {...{ [PAGE_COVER_ATTR]: '' }}
      role="alertdialog"
      aria-modal="true"
      aria-label="This page belongs to another account"
      tabIndex={-1}
      className="pointer-events-auto fixed inset-0 z-[2147483647] flex items-start justify-center overflow-auto bg-white outline-none"
    >
      <div>
        <Refusal text={PAGE_REFUSAL} />
        <div className="px-6">
          <button
            type="button"
            className="rounded-lg bg-gray-900 px-4 py-2 text-sm font-medium text-white"
            onClick={() => { window.open('/login', '_blank', 'noopener') }}
          >
            Sign in
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
