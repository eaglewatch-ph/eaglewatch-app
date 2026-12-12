'use client'

import { useEffect, useState } from 'react'
import { isStorageAvailable } from '@/lib/safe-storage'
import { reportStorageBlocked } from '@/lib/monitoring/report-storage-blocked'
import WarningBanner, { WarningIcon } from '@/components/WarningBanner'

// Sibling of InAppBrowserBanner, for the other class of browser that cannot
// complete a sign-in: one where the guard (or an MDM policy, or a privacy app)
// has blocked cookies / site data for this origin.
//
// WHY IT MATTERS ON THE SIGN-IN PAGES SPECIFICALLY: auth here is cookie-based
// (@supabase/ssr, see lib/supabase/client.ts + middleware.ts). With cookies
// blocked the guard taps "Sign in with Google" (or types a valid training
// code), completes the challenge, and lands straight back on the sign-in page
// with no error — an invisible loop they have no way to diagnose. Telling them
// up front is the whole point.
//
// WHY IT MATTERS INSIDE THE APP: a guard who is already signed in gets no
// explanation at all when their prefs and drafts stop persisting. Worse, the
// offline queue is IndexedDB (lib/offline/idb.ts), which is denied on the same
// origins — so lib/offline/queue.ts `enqueue()` throws QUEUE_UNAVAILABLE and a
// report filed with no signal is REFUSED until site data is allowed.
// The `inline` variant exists to say so on the surfaces where that bites.
//
// The two conditions are reported separately because they are not the same
// fault and do not have the same consequence:
//   • cookies blocked  → sign-in cannot work at all. Hard blocker. (Already
//                        inside the app, it means the session dies on reload.)
//   • storage blocked  → sign-in works; drafts, column prefs and the offline
//                        queue just don't persist. Degraded, not broken.
// A locked-down Android WebView commonly has the second without the first.
//
// NOT DISMISSIBLE, deliberately: a dismissal flag would have to live in the
// storage this banner exists to report as unavailable. The `inline` variant is
// a single line with the instructions behind a disclosure instead.

type Probe = { checked: boolean; cookies: boolean; storage: boolean }

/** Real write/read probe — navigator.cookieEnabled alone lies on some Androids. */
function cookiesWork(): boolean {
  try {
    if (!navigator.cookieEnabled) return false
    const key = '__ew_cookie_probe__'
    document.cookie = `${key}=1; path=/; SameSite=Lax`
    const ok = document.cookie.includes(`${key}=1`)
    document.cookie = `${key}=; path=/; Max-Age=0; SameSite=Lax`
    return ok
  } catch {
    return false
  }
}

/** The OS-level fix, shared by both variants. */
function FixInstructions() {
  return (
    <div className="text-xs text-amber-900 space-y-2 pl-1">
      <div>
        <p className="font-semibold">Android (Chrome)</p>
        <ol className="list-decimal list-inside space-y-1 mt-1">
          <li>Tap the icon to the left of the web address at the top.</li>
          <li>Tap <em>Cookies and site data</em>.</li>
          <li>Turn <em>Allow cookies</em> on (or switch it off &ldquo;Blocked&rdquo;).</li>
          <li>Come back here and reload the page.</li>
        </ol>
      </div>
      <div>
        <p className="font-semibold">iPhone (Safari)</p>
        <ol className="list-decimal list-inside space-y-1 mt-1">
          <li>Open <em>Settings</em> &rarr; <em>Safari</em>.</li>
          <li>Turn <em>Block All Cookies</em> off.</li>
          <li>Come back here and reload the page.</li>
        </ol>
      </div>
      <p className="text-amber-700">
        If the setting is greyed out, the phone is managed by your employer&rsquo;s
        device policy — ask the office to allow this site.
      </p>
    </div>
  )
}

export type SiteDataBlockedVariant = 'card' | 'inline'

/**
 * @param variant `card` (default) is the sign-in treatment: a full instruction
 *   panel sized for the login card, where the consequence is "you cannot get
 *   in". `inline` is the in-app treatment: one amber line across the top of the
 *   shell with the instructions behind a disclosure, because the consequence
 *   there is "this device won't remember things" and a permanent instruction
 *   panel on every page would be worse than the fault it describes.
 */
export default function SiteDataBlockedBanner({
  variant = 'card',
}: { variant?: SiteDataBlockedVariant } = {}) {
  const [probe, setProbe] = useState<Probe>({ checked: false, cookies: true, storage: true })

  useEffect(() => {
    const cookies = cookiesWork()
    const storage = isStorageAvailable()
    setProbe({ checked: true, cookies, storage })
    // The only place in the app that already runs both probes, so it is the
    // one choke point where counting affected devices costs nothing extra.
    // reportStorageBlocked defers to idle, dedupes per page load, no-ops when
    // nothing is blocked, and cannot throw — see its header.
    reportStorageBlocked({
      storageBlocked: !storage,
      cookiesBlocked: !cookies,
      surface: variant === 'inline' ? 'in-app' : 'signin',
    })
  }, [variant])

  if (!probe.checked || (probe.cookies && probe.storage)) return null

  const hardBlock = !probe.cookies

  if (variant === 'inline') {
    return (
      <div role="status" className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-amber-900">
        <details className="mx-auto max-w-3xl">
          <summary className="flex cursor-pointer list-none items-center gap-2 py-1 text-xs font-medium">
            <WarningIcon className="h-4 w-4 flex-shrink-0 text-amber-600" />
            <span className="min-w-0 flex-1">
              {hardBlock
                ? 'This browser is blocking Eaglewatch cookies — you will be signed out when the page reloads.'
                : 'This browser is blocking Eaglewatch site data — drafts, table settings and reports saved offline will not be kept on this device.'}
            </span>
            <span className="flex-shrink-0 underline underline-offset-2">How to fix</span>
          </summary>
          <div className="pt-2 pb-1">
            <FixInstructions />
          </div>
        </details>
      </div>
    )
  }

  return (
    <WarningBanner
      title={hardBlock ? 'Allow cookies for Eaglewatch to sign in' : 'This browser is blocking Eaglewatch site data'}
      description={
        hardBlock
          ? 'Your browser is blocking cookies for this site. Sign-in will keep sending you back to this page until cookies are allowed.'
          : 'Sign-in will work, but this device will not remember your drafts, table settings, or offline pages.'
      }
    >
      <FixInstructions />
    </WarningBanner>
  )
}
