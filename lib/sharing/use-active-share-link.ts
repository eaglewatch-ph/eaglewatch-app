'use client'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ACTIVE_LOOKUP_FAILED } from '@/lib/sharing/share-token'

export type DialogLink = { token: string; url: string; expires_at: string; last_seen_at: string | null }
export type ActiveLinkState =
  | { status: 'loading' }
  | { status: 'absent' }
  | { status: 'present'; link: DialogLink }
  | { status: 'error'; error: string }

const LOADING: ActiveLinkState = { status: 'loading' }

/**
 * Existing-link state for the share dialogs. "Loading" and "lookup failed" are
 * NOT "no link": treating them as absent let Create fire while a link already
 * existed. `settled` gates every mutation button. `setLink` (after a mutation)
 * bumps a generation so a lookup that resolves late is discarded.
 *
 * The stored state carries the key it was loaded for (resource, open-session,
 * retry attempt). A key mismatch reads as `loading`, so the first frame after a
 * reopen, a resource change or Retry never shows the previous link.
 */
export function useActiveShareLink(
  open: boolean,
  resourceKey: string,
  load: () => Promise<{ ok: true; data: DialogLink | null } | { ok: false; error: string }>,
) {
  const [attempt, setAttempt] = useState(0)
  // Count open-sessions in render (React's "adjust state on prop change"
  // pattern) so the key changes in the SAME render that reopens the dialog.
  const [session, setSession] = useState(0)
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) setSession((s) => s + 1)
  }
  const key = `${resourceKey}:${session}:${attempt}`
  const [stored, setStored] = useState<{ key: string; value: ActiveLinkState } | null>(null)
  const gen = useRef(0)
  // The COMMITTED key, for setLink. Written in a layout effect, not in render: a
  // render React abandons (suspended transition, interrupted concurrent render)
  // must not leave a key that was never committed.
  const keyRef = useRef(key)
  useLayoutEffect(() => { keyRef.current = key })
  // The latest `load` closure, read inside the effect so an inline arrow from
  // the caller does not re-run the lookup on every render.
  const loadRef = useRef(load)
  loadRef.current = load

  useEffect(() => {
    if (!open) return
    const mine = ++gen.current
    loadRef.current()
      .then((r) => {
        if (gen.current !== mine) return
        setStored({ key, value: !r.ok ? { status: 'error', error: r.error } : r.data ? { status: 'present', link: r.data } : { status: 'absent' } })
      })
      .catch(() => {
        if (gen.current === mine) setStored({ key, value: { status: 'error', error: ACTIVE_LOOKUP_FAILED } })
      })
    // gen is a plain counter, not a DOM ref: the cleanup must bump the LIVE value to discard this lookup.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- generation counter, not a rendered node
    return () => { gen.current++ }
  }, [open, key])

  const setLink = useCallback((link: DialogLink | null) => {
    gen.current++
    setStored({ key: keyRef.current, value: link ? { status: 'present', link } : { status: 'absent' } })
  }, [])
  const retry = useCallback(() => setAttempt((n) => n + 1), [])

  const state = stored && stored.key === key ? stored.value : LOADING
  return { state, settled: state.status === 'present' || state.status === 'absent', setLink, retry }
}
