'use client'

// Dev check: in a development build only, `?simulate-auth-lock-hang=1` on any page that mounts this banner raises the hang flag.

// "Sign-in is stuck on this phone" prompt. Shown once something on this page load saw supabase-js's auth lock hang
// (lib/supabase/auth-lock-health.ts: an upload, a realtime feed, or the return-from-background probe). Reloading
// re-creates the browser client and its lock, which is the actual fix, so the banner is one tap. Dismissal lasts for
// the current hang (it resets when the flag goes down), in memory only (hard rule h11: no storage). Also mounts the return-from-background probe.
//
// Mounted next to SiteDataBlockedBanner (dashboard layout, offline hub) plus the showcase layout.

import { useEffect, useState } from 'react'
import { noteAuthLockHang, useAuthLockHang } from '@/lib/supabase/auth-lock-health'
import { useSessionProbeOnReturn } from '@/lib/supabase/session-return-probe'
import { useOnlineStatus } from '@/lib/offline/use-online-status'
import { WarningIcon } from '@/components/WarningBanner'

export type AuthLockHangBannerVariant = 'inline' | 'floating'

/** `inline` (default) is a full-width amber strip in the page flow; `floating` overlays the top (full-screen shells). */
export default function AuthLockHangBanner({ variant = 'inline' }: { variant?: AuthLockHangBannerVariant } = {}) {
  useSessionProbeOnReturn()
  const hung = useAuthLockHang()
  // Offline (e.g. the offline hub) a reload cannot fix anything and may lose unsaved input, so stay quiet until back online.
  const online = useOnlineStatus()
  const [dismissed, setDismissed] = useState(false)
  // Development builds only (NODE_ENV is inlined, so this is dead code in production and preview builds). Only the flag is
  // raised: no Sentry report and no upload skip window, so nothing real changes. The URL is read here, never storage (h11).
  useEffect(() => {
    if (process.env.NODE_ENV !== 'development') return
    try {
      if (new URLSearchParams(window.location.search).get('simulate-auth-lock-hang') !== '1') return
    } catch {
      return
    }
    const withdraw = noteAuthLockHang('simulated')
    return () => { withdraw() }
  }, [])
  // Dismissal covers one continuous hang. The flag can fall again (every note withdrawn: the calls were only slow), and a
  // later hang is a new episode that must show the prompt; a further note during the SAME outstanding hang stays dismissed.
  useEffect(() => { if (!hung) setDismissed(false) }, [hung])
  if (!hung || dismissed || !online) return null

  return (
    <div
      role="alert"
      className={`border-b border-amber-200 bg-amber-50 px-4 py-2 text-amber-900 ${variant === 'floating' ? 'fixed inset-x-0 top-0 z-50 shadow' : ''}`}
    >
      <div className="mx-auto flex max-w-3xl items-start gap-2 text-xs">
        <WarningIcon className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-600" />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="font-medium">Sign-in is stuck on this phone. Reload to fix it. Anything you typed that is not saved may be lost.</p>
          <p lang="tl">Naka-stuck ang sign-in sa phone na ito. I-reload para maayos. Maaaring mawala ang hindi pa nase-save na tinype mo.</p>
        </div>
        <button
          type="button"
          onClick={() => window.location.reload()}
          aria-label="Reload the page / I-reload ang page"
          className="min-h-11 flex-shrink-0 rounded bg-amber-600 px-3 text-xs font-semibold text-white hover:bg-amber-700"
        >
          Reload / I-reload
        </button>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label="Dismiss / Isara"
          className="min-h-11 min-w-11 flex-shrink-0 text-amber-700 underline underline-offset-2"
        >
          ✕
        </button>
      </div>
    </div>
  )
}
