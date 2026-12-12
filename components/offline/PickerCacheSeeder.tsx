'use client'

// components/offline/PickerCacheSeeder.tsx
// Mounted once in the dashboard layout (beside QueueRunner) — for field roles
// only (guard / sa / supervisor); admin sessions skip the seed cost entirely.
// Renders nothing.
// On mount (if online) it refreshes the offline picker cache respecting the
// 30-min throttle; on every `online` event it force-refreshes. All work is
// best-effort (refreshPickerCache and warmColdOpenShells never throw) and runs after paint, so it
// adds no blocking work to navigation. Detachments cache for any logged-in
// user; the scoped employee slice only for SA/supervisor (see picker-seed-scope).

import { useEffect } from 'react'
import { whenDataOwnerSettled } from '@/lib/offline/data-owner'
import { refreshPickerCache } from '@/lib/offline/picker-cache'
import { isOnline } from '@/lib/offline/use-online-status'
import { warmColdOpenShells } from '@/lib/offline/warm-shells'

export default function PickerCacheSeeder() {
  useEffect(() => {
    // First run: seed only after the account-change tidy has cleared and stamped, or its clear
    // could wipe the first identity/roster write (whenDataOwnerSettled caps the wait at ~1 s).
    const seed = async (force: boolean) => {
      await whenDataOwnerSettled()
      await refreshPickerCache({ force })
      // OD8: with the identity seeded, warm this user's own form shells (never throws; own guards).
      void warmColdOpenShells()
    }
    if (isOnline()) void seed(false)
    function onOnline() {
      void seed(true)
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [])

  return null
}
