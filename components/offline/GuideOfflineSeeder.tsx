'use client'

// components/offline/GuideOfflineSeeder.tsx
// Keeps the phone's saved Guard Guide fresh (#2428). Mounted in the dashboard layout for every signed-in role (the admin tier
// included) and on /pending (a deactivated account is redirected there and never mounts the dashboard layout, so without it the
// copy would outlive the deactivation). Renders nothing.
//
// On mount (once the account-change tidy has settled) and on every `online` event, when online, it asks the server through
// refreshGuide. No time throttle: the route's first checks are cheap and a denial must reach a phone on its next online load.
// A `failed` result (the ordered commit aborted twice) is retried once after 5 s.

import { useEffect } from 'react'
import { whenDataOwnerSettled } from '@/lib/offline/data-owner'
import { refreshGuide } from '@/lib/offline/guide-store'
import { isOnline } from '@/lib/offline/use-online-status'

export const GUIDE_FAILED_RETRY_MS = 5_000

export default function GuideOfflineSeeder(): null {
  useEffect(() => {
    let cancelled = false
    let retry: ReturnType<typeof setTimeout> | null = null
    const run = async () => {
      await whenDataOwnerSettled()
      if (cancelled || !isOnline()) return
      const { result } = await refreshGuide()
      if (result === 'failed' && !cancelled && retry === null) {
        retry = setTimeout(() => {
          retry = null
          if (!cancelled && isOnline()) void refreshGuide()
        }, GUIDE_FAILED_RETRY_MS)
      }
    }
    void run()
    const onOnline = () => void run()
    window.addEventListener('online', onOnline)
    return () => {
      cancelled = true
      if (retry !== null) clearTimeout(retry)
      window.removeEventListener('online', onOnline)
    }
  }, [])
  return null
}
