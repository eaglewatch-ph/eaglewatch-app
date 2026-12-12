'use client'

// lib/offline/use-queue-viewer.ts
// Who may the hub's queue lists and badges show items for? The one account the session cookie,
// read now, names (admission rule A0, via `useSessionOwnerState`). Everything else is "another
// account": counted, never labelled, never actionable (Fable F2).
//
//   ready === false  before the first cookie read settles and while a read is doubtful
//                    (`pending` / `covered`): callers render nothing, so a user's own items never
//                    flash as "another account's";
//   ready === true, userId === null   signed out / unknown / the owner closed: every item is foreign;
//   userId           the admitted user.
//
// No clock reads in render: timers start inside the effect.

import { useEffect, useState } from 'react'
import { localSessionUser } from '@/lib/offline/local-session'
import { subscribeNotices } from '@/lib/offline/notices'
import { subscribeQueueChange } from '@/lib/offline/queue'
import { RECHECK_MS, useSessionOwnerState } from '@/lib/offline/use-session-owner'

export interface QueueViewer {
  ready: boolean
  userId: string | null
}

type Read = { done: boolean; id: string | null }

function cookieUserId(): string | null {
  const session = localSessionUser()
  return session.kind === 'user' ? session.id : null
}

export function useQueueViewer(): QueueViewer {
  const [read, setRead] = useState<Read>({ done: false, id: null })
  const state = useSessionOwnerState(read.id)

  useEffect(() => {
    const reread = () => {
      const id = cookieUserId()
      setRead((prev) => (prev.done && prev.id === id ? prev : { done: true, id }))
    }
    reread()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') reread()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pageshow', reread)
    window.addEventListener('focus', reread)
    const offNotice = subscribeNotices(['signing-out'], reread)
    const offQueue = subscribeQueueChange(reread)
    const interval = setInterval(() => {
      if (document.visibilityState !== 'hidden') reread()
    }, RECHECK_MS)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pageshow', reread)
      window.removeEventListener('focus', reread)
      offNotice()
      offQueue()
      clearInterval(interval)
    }
  }, [])

  // A closed owner means the cookie moved on: read again so the new user is picked up.
  useEffect(() => {
    if (state !== 'closed') return
    const id = cookieUserId()
    setRead((prev) => (prev.id === id ? prev : { done: true, id }))
  }, [state])

  if (!read.done) return { ready: false, userId: null }
  if (read.id === null) return { ready: true, userId: null }
  if (state === 'open') return { ready: true, userId: read.id }
  if (state === 'closed') return { ready: true, userId: null }
  return { ready: false, userId: null }
}
