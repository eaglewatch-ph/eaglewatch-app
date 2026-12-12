'use client'

// lib/offline/use-admitted-identity.ts
// The hub's identity-derived cards (A8.5) read the cached identity only through here: the record
// comes from `getAdmittedIdentity()` (cookie user must equal the stamped user) and is shown only
// while `useSessionOwner(identity.userId)` stays true. Nothing renders on `unknown`, signed-out,
// another account's record, a denied identity etag, or before the first read.
//
// Re-read on mount, pageshow/focus/visible, and a deny/revision notice for the IDENTITY resource
// only: a notice about another resource does not touch the cards.

import { useEffect, useState } from 'react'
import { getAdmittedIdentity, IDENTITY_META_KEY, type CachedIdentity } from '@/lib/offline/identity'
import { subscribeNotices } from '@/lib/offline/notices'
import { useSessionOwner } from '@/lib/offline/use-session-owner'

export interface AdmittedIdentity {
  identity: CachedIdentity | null
  /** `Date.now()` taken in the read callback (never in render); null with no identity. */
  readAt: number | null
}

const NONE: AdmittedIdentity = { identity: null, readAt: null }

export function useAdmittedIdentity(): AdmittedIdentity {
  const [loaded, setLoaded] = useState<AdmittedIdentity>(NONE)
  const admitted = useSessionOwner(loaded.identity?.userId)

  useEffect(() => {
    let alive = true
    const read = () => {
      getAdmittedIdentity()
        .then((identity) => {
          if (!alive) return
          setLoaded((prev) =>
            prev.identity?.userId === identity?.userId && prev.identity?.seededAt === identity?.seededAt
              ? prev
              : identity
                ? { identity, readAt: Date.now() }
                : NONE,
          )
        })
        .catch(() => {
          if (alive) setLoaded(NONE)
        })
    }
    read()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') read()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pageshow', read)
    window.addEventListener('focus', read)
    const offNotice = subscribeNotices(['deny', 'revision'], read, { resource: IDENTITY_META_KEY })
    return () => {
      alive = false
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pageshow', read)
      window.removeEventListener('focus', read)
      offNotice()
    }
  }, [])

  return admitted ? loaded : NONE
}
