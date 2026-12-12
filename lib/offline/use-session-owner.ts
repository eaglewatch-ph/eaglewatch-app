'use client'

// lib/offline/use-session-owner.ts
// The one hook every offline gate uses to ask "may THIS phone's user see data
// stamped with `ownerId` right now?" (admission rule A0). The answer is the session
// cookie read NOW (`localSessionUser`), never anything persisted.
//
// Four states (Fable F5):
//   pending  server snapshot and the client render before the first read: the gate
//            renders NOTHING, so no server HTML or first client render carries form markup;
//   open     the cookie names the owner (and no sign-out is latched for them);
//   covered  only ever reached from `open`: a later read did not match. The subtree
//            stays mounted (state intact) but hidden/inert, for a torn mid-rewrite read
//            or a quick tab flip. A second non-matching read CONFIRM_DELAY_MS later closes
//            it; a matching read restores it;
//   closed   unmounted.
// The FIRST read decides: a non-match is `closed` at once. The confirm delay never
// keeps content mounted that was not already open.
//
// Re-evaluated on mount, `visibilitychange` (visible), `pageshow` (incl. bfcache
// restores), `focus`, every RECHECK_MS while the page is not hidden, on a latch
// change, and a `signing-out` notice for the owner's current session closes at once (a `sign-out-cancelled` one releases the latch).
//
// No clock reads here: timers only start inside effects/event handlers.

import { useEffect, useState, useSyncExternalStore } from 'react'
import { localSessionUser } from '@/lib/offline/local-session'
import {
  applySignOutNotice,
  isSignedOutLatched,
  subscribeLatch,
  subscribeNotices,
} from '@/lib/offline/notices'

/** Second-read delay before a non-matching `covered` subtree closes. Task 4 / S1d observed a
 *  longest non-user run of 1.1 ms during a real rewrite; 300 is the floor the plan set. */
export const CONFIRM_DELAY_MS = 300
export const RECHECK_MS = 30_000

export type SessionOwnerState = 'pending' | 'open' | 'covered' | 'closed'

type Store = {
  subscribe: (cb: () => void) => () => void
  getSnapshot: (ownerId: string | null) => SessionOwnerState
  setOwner: (ownerId: string | null) => void
  start: () => () => void
}

function createOwnerStore(initialOwner: string | null): Store {
  let owner = initialOwner
  let state: SessionOwnerState = 'pending'
  let timer: ReturnType<typeof setTimeout> | null = null
  const listeners = new Set<() => void>()

  const set = (next: SessionOwnerState) => {
    if (next === state) return
    state = next
    for (const l of Array.from(listeners)) l()
  }
  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  // One read: is the cookie's user the owner, and is that user mid sign-out?
  const read = (): 'admitted' | 'latched' | 'no' => {
    const s = localSessionUser()
    const latched = isSignedOutLatched(s)
    if (!owner || s.kind !== 'user' || s.id !== owner) return 'no'
    return latched ? 'latched' : 'admitted'
  }

  const evaluate = () => {
    const r = read()
    if (r === 'admitted') {
      clearTimer()
      set('open')
      return
    }
    if (r === 'latched') {
      // A deliberate sign-out, not a doubtful read: no covered stage.
      clearTimer()
      set('closed')
      return
    }
    if (state === 'pending') {
      set('closed') // the first read decides
    } else if (state === 'open') {
      set('covered')
      clearTimer()
      timer = setTimeout(() => {
        timer = null
        if (state !== 'covered') return
        set(read() === 'admitted' ? 'open' : 'closed')
      }, CONFIRM_DELAY_MS)
    }
    // covered: the confirm timer is already pending; closed: stays closed.
  }

  return {
    subscribe(cb) {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
    getSnapshot(ownerId) {
      // A render for a different owner than the one this state was read for is pending,
      // so an owner change can never flash the old owner's content.
      return ownerId === owner ? state : 'pending'
    },
    setOwner(next) {
      if (next === owner) return
      owner = next
      clearTimer()
      state = 'pending'
      for (const l of Array.from(listeners)) l()
    },
    start() {
      const onVisibility = () => {
        if (document.visibilityState === 'visible') evaluate()
      }
      const onTrigger = () => evaluate()
      document.addEventListener('visibilitychange', onVisibility)
      window.addEventListener('pageshow', onTrigger)
      window.addEventListener('focus', onTrigger)
      const interval = setInterval(() => {
        if (document.visibilityState !== 'hidden') evaluate()
      }, RECHECK_MS)
      const offNotice = subscribeNotices(['signing-out', 'sign-out-cancelled'], (n) => {
        // This tab's latch (the sender's tab marked its own), or its release when the sign-out failed.
        applySignOutNotice(n)
        // Then the same read as every other trigger: a notice for the current session closes the gate
        // (latched), a stale one (an older session, another user) is pruned by that read and leaves an
        // open form open and mounted (R6-F1).
        evaluate()
      })
      const offLatch = subscribeLatch(evaluate)
      evaluate()
      return () => {
        document.removeEventListener('visibilitychange', onVisibility)
        window.removeEventListener('pageshow', onTrigger)
        window.removeEventListener('focus', onTrigger)
        clearInterval(interval)
        offNotice()
        offLatch()
        clearTimer()
      }
    },
  }
}

const getServerSnapshot = (): SessionOwnerState => 'pending'

export function useSessionOwnerState(ownerId: string | null | undefined): SessionOwnerState {
  const owner = ownerId ?? null
  const [store] = useState(() => createOwnerStore(owner))
  const state = useSyncExternalStore(
    store.subscribe,
    () => store.getSnapshot(owner),
    getServerSnapshot,
  )
  useEffect(() => {
    store.setOwner(owner)
    return store.start()
  }, [store, owner])
  return state
}

/** True = admitted (`open`). Prefer `useSessionOwnerState` when a gate needs `covered`. */
export function useSessionOwner(ownerId: string | null | undefined): boolean {
  return useSessionOwnerState(ownerId) === 'open'
}
