'use client'

// A form that leaves by a HARD navigation (window.location.assign) after a confirmed
// submit can come back via the browser's Back button from the back/forward cache: the
// page is restored with its whole JS heap, so the filed form is still on screen (photo
// attached, Submit locked). The caller marks `submittedRef.current = true` ONLY when the
// server confirmed success; on a persisted `pageshow` we then hand the form back as a
// fresh one. The marker is an in-memory ref - it survives a bfcache restore, needs no
// storage (so blocked storage cannot trip it) and is false for unsent work, which a
// restore must leave alone (including a failed or still-uploading photo).

import { useEffect, useRef } from 'react'

export function useResetAfterBfcacheSubmit(
  submittedRef: { current: boolean },
  reset: () => void,
): void {
  // Latest reset without re-registering the listener on every render.
  const resetRef = useRef(reset)
  useEffect(() => { resetRef.current = reset })

  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (!e.persisted || !submittedRef.current) return
      submittedRef.current = false
      resetRef.current()
    }
    window.addEventListener('pageshow', onPageShow)
    return () => window.removeEventListener('pageshow', onPageShow)
  }, [submittedRef])
}
