// lib/hooks/use-reset-timer.ts
//
// One pending "reset" timer for a flash message ("Saved", "Copied", a toast).
// A bare `setTimeout(() => setMsg(null), ms)` leaks two ways: it fires after
// the component unmounted, and an earlier message's timer wipes a newer
// message early. This hook owns a single timer so neither can happen:
//
//   - `after(fn, ms)` clears any pending timer, then schedules `fn`; the slot
//     is emptied before `fn` runs.
//   - `cancel()` clears a pending timer. Call it before writing the same
//     message state without scheduling a clear (an error, a new save starting).
//   - The timer is cleared on unmount, and `after()` is a no-op once the
//     component has unmounted (callers invoke it from async continuations such
//     as clipboard writes or server actions that can resolve after navigation).
//
//     const timer = useResetTimer()
//     timer.after(() => setCopied(false), 2000)
//
// The returned object has the same identity on every render, so it never needs
// to be listed in a hook dependency array.

'use client'

import { useEffect, useRef } from 'react'

export type UseResetTimer = {
  /** Replace any pending timer with one that runs `fn` after `ms`. */
  after: (fn: () => void, ms: number) => void
  /** Clear the pending timer, if any. */
  cancel: () => void
}

export function useResetTimer(): UseResetTimer {
  const alive = useRef(false)
  const handle = useRef<ReturnType<typeof setTimeout> | null>(null)
  const api = useRef<UseResetTimer | null>(null)

  if (api.current === null) {
    const cancel = () => {
      if (handle.current !== null) {
        clearTimeout(handle.current)
        handle.current = null
      }
    }
    api.current = {
      after: (fn, ms) => {
        if (!alive.current) return
        cancel()
        handle.current = setTimeout(() => {
          handle.current = null
          fn()
        }, ms)
      },
      cancel,
    }
  }

  const stable = api.current
  // Set in the effect body (not at render) so Strict Mode's mount, cleanup,
  // mount sequence leaves the hook alive.
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      stable.cancel()
    }
  }, [stable])

  return stable
}
