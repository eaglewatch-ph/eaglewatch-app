'use client'

// components/offline/OfflineDataOwner.tsx
// A6 account-change tidy. Mounted once in the dashboard layout for EVERY role (an admin-only
// session never mounts PickerCacheSeeder, yet may still have been the next user on a field
// worker's phone: Fable F3). When the cookie's user is not the user the phone's per-user data
// was last tidied for, clear it and re-stamp `meta.dataOwner`.
//
// HYGIENE ONLY. Whether A's data is shown to B is decided by the admission rule (A0: the cookie
// read now, `useSessionOwner`), which closes it whether or not this ran or succeeded.
//
// Keyed by the profile id in the layout (F7: impersonation start/stop swaps the account inside a
// still-mounted layout), and it re-evaluates on the same triggers as the gate hook, because the
// cookie can also change under a mounted tab (a sign-in in another tab, the auth callback).
// Renders nothing.

import { useEffect } from 'react'
import { clearOfflineUserData } from '@/lib/offline/clear-user-data'
import { markDataOwnerSettled, readDataOwner, writeDataOwner } from '@/lib/offline/data-owner'
import { localSessionUser } from '@/lib/offline/local-session'
import { isSignedOutLatched } from '@/lib/offline/notices'
import { RECHECK_MS } from '@/lib/offline/use-session-owner'

export default function OfflineDataOwner() {
  useEffect(() => {
    let cancelled = false
    let busy = false
    let attempted: string | null = null // one tidy per user per mount: a stamp that cannot be written must not loop

    const evaluate = async () => {
      if (busy) return
      const session = localSessionUser()
      if (session.kind !== 'user' || isSignedOutLatched(session)) return
      if (attempted === session.id) return
      busy = true
      try {
        const id = session.id
        if ((await readDataOwner()) === id) {
          attempted = id
          return
        }
        attempted = id
        try {
          await clearOfflineUserData()
        } catch {
          /* clearing is hygiene; stamping and the gate rule do not depend on it */
        }
        if (cancelled) return
        // Stamp only if the same user is still signed in: never stamp B's id over A's cookie.
        const after = localSessionUser()
        if (after.kind === 'user' && after.id === id) await writeDataOwner(id)
      } finally {
        busy = false
        if (attempted) markDataOwnerSettled(attempted) // release seeders that waited on this tidy
      }
    }

    const onVisibility = () => {
      if (document.visibilityState === 'visible') void evaluate()
    }
    const onTrigger = () => void evaluate()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pageshow', onTrigger)
    window.addEventListener('focus', onTrigger)
    const interval = setInterval(() => {
      if (document.visibilityState !== 'hidden') void evaluate()
    }, RECHECK_MS)
    void evaluate()
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pageshow', onTrigger)
      window.removeEventListener('focus', onTrigger)
      clearInterval(interval)
    }
  }, [])

  return null
}
