'use client'

// lib/offline/use-saved-guide.ts
// The saved Guard Guide as React state: `savedGuideFor` (the one admission read) plus the owner gate (`useSessionOwnerState`, rule
// A0) for the record's user.
//
// Re-read on mount, on `revision` and `deny` notices for `guide` (a `deny` sets `none` BEFORE the async re-read), on
// `visibilitychange` / `pageshow` / `focus`, every 60 s while the document is visible, and by a one-shot timer set to the first
// expired millisecond of a `valid` copy (re-armed in chunks below the 2^31-1 ms `setTimeout` limit: 30 days exceeds it). The timer
// and the re-read are what close an open reader at day 30 and after a missed cross-tab notice; the owner gate alone only reads the
// cookie. Every read takes a token and a result older than the latest deny / revision / re-read is dropped, so a slow old read can
// never restore content after a deny.
//
// `now` is `Date.now()` taken in the effect that read (0 before it): never read in render.

import { useCallback, useEffect, useRef, useState } from 'react'
import { GUIDE_RESOURCE, savedGuideFor, type SavedGuide } from '@/lib/offline/guide-store'
import { subscribeNotices } from '@/lib/offline/notices'
import { useSessionOwnerState } from '@/lib/offline/use-session-owner'

export const GUIDE_RECHECK_MS = 60_000
const MAX_TIMEOUT_MS = 2 ** 31 - 1

export type UseSavedGuide = {
  saved: SavedGuide | { state: 'loading' }
  now: number
  reload: () => void
}

export function useSavedGuide(): UseSavedGuide {
  const [read, setRead] = useState<{ saved: SavedGuide | { state: 'loading' }; now: number }>({
    saved: { state: 'loading' },
    now: 0,
  })
  const token = useRef(0)
  const mounted = useRef(true)

  const load = useCallback(async () => {
    const mine = ++token.current
    // clock-render-ok: runs from an effect, a notice or a timer (never during render); `now` is 0 until the first read
    const at = Date.now()
    // clock-render-ok: same read as above, taken in the effect-triggered load
    const saved = await savedGuideFor(at)
    if (!mounted.current || mine !== token.current) return // a newer read, deny or revision superseded this one
    setRead({ saved, now: at })
  }, [])

  useEffect(() => {
    mounted.current = true
    void load()
    const offNotices = subscribeNotices(
      ['revision', 'deny'],
      (n) => {
        if (n.kind === 'deny') {
          token.current += 1 // an in-flight older read must not restore content after this
          setRead((r) => ({ ...r, saved: { state: 'none' } }))
        }
        void load()
      },
      { resource: GUIDE_RESOURCE },
    )
    const onVisible = () => {
      if (document.visibilityState === 'visible') void load()
    }
    const onTrigger = () => void load()
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('pageshow', onTrigger)
    window.addEventListener('focus', onTrigger)
    const interval = setInterval(() => {
      if (document.visibilityState !== 'hidden') void load()
    }, GUIDE_RECHECK_MS)
    return () => {
      mounted.current = false
      offNotices()
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('pageshow', onTrigger)
      window.removeEventListener('focus', onTrigger)
      clearInterval(interval)
    }
  }, [load])

  // One-shot timer at the first expired millisecond of a valid copy.
  const expiresAt = read.saved.state === 'valid' ? read.saved.expiresAt : null
  useEffect(() => {
    if (expiresAt === null) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const arm = () => {
      const left = expiresAt - Date.now()
      if (left <= 0) {
        void load()
        return
      }
      timer = setTimeout(arm, Math.min(left, MAX_TIMEOUT_MS))
    }
    arm()
    return () => {
      if (timer !== null) clearTimeout(timer)
    }
  }, [expiresAt, load])

  const reload = useCallback(() => void load(), [load]) // stable: effects that depend on it must not re-run every render
  const owner = read.saved.state === 'valid' ? read.saved.record.userId : null
  const ownerState = useSessionOwnerState(owner)
  let saved = read.saved
  if (saved.state === 'valid') {
    if (ownerState === 'closed') saved = { state: 'none' }
    else if (ownerState !== 'open') saved = { state: 'loading' } // pending / covered: render nothing, no flash of the empty-state text
  }
  return { saved, now: read.now, reload }
}
