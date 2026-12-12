// app/offline/page.tsx
'use client'
// Offline hub — precached by the SW (build-sw.mjs additionalPrecacheEntries) so
// it renders with no network as the navigation fallback (app/sw.ts rule 8).
// Everything here reads from local IndexedDB (the offline queue) or is static —
// NO server round-trip. Composes the merged PR3a/PR3b offline infra.

import { useEffect, useState } from 'react'
import Link from 'next/link'
import QueuePendingBadge from '@/components/offline/QueuePendingBadge'
import QueuePendingList from '@/components/offline/QueuePendingList'
import QueueFailedList from '@/components/offline/QueueFailedList'
import QueueNotedList from '@/components/offline/QueueNotedList'
import { useOnlineStatus } from '@/lib/offline/use-online-status'
import { COLD_OPEN_FORMS, visibleColdOpenForms } from '@/lib/offline/cold-open-forms'
import { useAdmittedIdentity } from '@/lib/offline/use-admitted-identity'
import { isShellReady } from '@/lib/offline/shell-ready'
import OfflineSupervisorReports from '@/components/offline/OfflineSupervisorReports'
import OfflineGuardWhereToReport from '@/components/offline/OfflineGuardWhereToReport'
import OfflineSaWhereToReport from '@/components/offline/OfflineSaWhereToReport'
import OfflineGuideCard from '@/components/offline/OfflineGuideCard'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import SiteDataBlockedBanner from '@/components/SiteDataBlockedBanner'
import AuthLockHangBanner from '@/components/auth/AuthLockHangBanner'

// Forms that are NOT cold-openable offline (they render live state) — shown as
// hinted links that open only when back online. Arrival renders live obligations.
const ONLINE_ONLY_ACTIONS = [
  { href: '/dashboard/reports/guard/arrival', label: 'Confirm arrival on post' },
]

export default function OfflinePage() {
  const [retrying, setRetrying] = useState(false)
  const online = useOnlineStatus()
  // Roles come only from the identity of the account the session cookie names right now (A0,
  // A8.5); otherwise null, which `visibleColdOpenForms` reads as the guard set (the safe default).
  const { identity } = useAdmittedIdentity()
  const roles = identity?.roles ?? null
  const identityUserId = identity?.userId ?? null
  // The online Confirm Arrival entry applies to this account (server-computed into the identity); an
  // unadmitted, missing or older-build identity hides it.
  const onlineOnlyActions = identity?.arrivalAvailable === true ? ONLINE_ONLY_ACTIONS : []
  const coldOpenForms = visibleColdOpenForms(COLD_OPEN_FORMS, roles)
  // Parameterized forms (PR3 supervisor daily reports) need a ?det and are
  // rendered by OfflineSupervisorReports, not as plain buttons.
  const plainForms = coldOpenForms.filter((f) => !f.parameterized)
  const hasParamSupervisorForms = coldOpenForms.some((f) => f.parameterized)

  const PORTAL_LABELS: Record<'guard' | 'supervisor' | 'sa', string> = {
    guard: 'Guard reports',
    supervisor: 'Supervisor reports',
    sa: 'SA reports',
  }
  const PORTAL_ORDER: Array<'guard' | 'supervisor' | 'sa'> = ['guard', 'supervisor', 'sa']
  const grouped = PORTAL_ORDER
    .map((portal) => ({ portal, forms: plainForms.filter((f) => f.portal === portal) }))
    .filter((g) => g.forms.length > 0)

  // A8.4: a form row is "ready" only when the cookie user, the phone's data owner and a cached
  // shell all agree; otherwise it says "Needs signal" while offline.
  const plainPaths = plainForms.map((f) => f.path).join('|')
  const [readyPaths, setReadyPaths] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    let alive = true
    const paths = plainPaths ? plainPaths.split('|') : []
    void Promise.all(paths.map(async (p) => ((await isShellReady(p)) ? p : null))).then((hits) => {
      if (alive) setReadyPaths(new Set(hits.filter((p): p is string => p !== null)))
    })
    return () => {
      alive = false
    }
  }, [plainPaths, identityUserId, online])

  function handleRetry() {
    setRetrying(true)
    // A short visual delay so the user sees feedback before reload.
    setTimeout(() => window.location.reload(), 300)
  }

  // Auto-retry when the connection comes back.
  useEffect(() => {
    function onOnline() {
      window.location.reload()
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [])

  return (
    <div className="min-h-dvh bg-gray-50 text-gray-900">
      {/* Everything below reads IndexedDB (the offline queue, the cached
          identity, the picker cache). On an origin with site data blocked all
          of it returns empty and enqueue() throws QUEUE_UNAVAILABLE — so this page
          would otherwise show a guard an empty queue and refuse their report
          with no hint as to why. Full-bleed, above the page padding. */}
      <SiteDataBlockedBanner variant="inline" />
      <AuthLockHangBanner />
      <div className="mx-auto w-full max-w-md space-y-6 px-4 py-8">
        {/* Header */}
        <div className="flex flex-col items-center text-center space-y-3">
          {/* Logo — plain <img> to the precached static icon. next/image would
              rewrite this to the /_next/image optimizer endpoint, which needs the
              network and would break the logo on this very (offline) page. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/icons/icon-192.png"
            alt="Eaglewatch"
            width={64}
            height={64}
            className="rounded-2xl"
          />
          <div className="space-y-1">
            <h1 className="text-xl font-semibold tracking-tight">
              {online ? 'Back online' : "You're offline"}
            </h1>
            <p className="text-sm text-gray-500 leading-relaxed">
              Your work is safe. Anything you save here sends automatically when
              you&rsquo;re back online.
            </p>
          </div>
          <QueuePendingBadge />
        </div>

        {/* What's waiting to send (from IndexedDB — works offline) */}
        <QueuePendingList className="rounded-xl border border-gray-200 bg-white p-4" />

        {/* Anything that couldn't send (Retry / Discard) */}
        <QueueFailedList className="rounded-xl border border-gray-200 bg-white p-4" />

        {/* Sent, but the server already had it (e.g. that day-off) — Dismiss */}
        <QueueNotedList className="rounded-xl border border-gray-200 bg-white p-4" />

        {/* Guard "Where to report" — self-hides for non-guards; shows cached
            detachment, address, map link, supervisor call button + streak.
            Populated on every online launch (Phase 5 offline resilience). */}
        <OfflineGuardWhereToReport />

        {/* SA "Your stores" — self-hides for non-SAs; shows cached store count,
            per-client breakdown, and a scrollable store list.
            Populated on every online launch (Phase 6 offline resilience). */}
        <OfflineSaWhereToReport />

        {/* The saved Guard Guide: hidden unless this account has a valid saved copy (#2428). */}
        <OfflineGuideCard />

        {/* Start a report */}
        <div className="rounded-xl border border-gray-200 bg-white p-4">
          <h2 className="text-sm font-semibold text-gray-900">Start a report</h2>

          {/* Cold-open forms — hard-nav <a> so the SW serves the cached shell
              even with no signal. Grouped by portal. These genuinely work offline. */}
          <div className="mt-3 space-y-4">
            {grouped.map((g) => (
              <div key={g.portal} className="space-y-2">
                {grouped.length > 1 && (
                  <p className="text-xs font-medium uppercase tracking-wide text-gray-400">
                    {PORTAL_LABELS[g.portal]}
                  </p>
                )}
                {g.forms.map((f) => (
                  <a
                    key={f.path}
                    href={f.path}
                    className={`block w-full rounded-lg bg-blue-600 px-4 py-3 text-center text-sm font-semibold text-white active:scale-[0.99] transition-transform ${TAP_ALWAYS}`}
                  >
                    {f.label}
                    {!online && !readyPaths.has(f.path) && (
                      <span className="mt-0.5 block text-[11px] font-normal text-blue-100">Needs signal</span>
                    )}
                    {f.degradesOffline && !online && (
                      <span className="mt-0.5 block text-[11px] font-normal text-blue-100">
                        {f.degradesOffline}
                      </span>
                    )}
                  </a>
                ))}
              </div>
            ))}
          </div>

          {/* Parameterized supervisor daily-report forms (PR3) — pick a
              detachment, then hard-nav to the form with ?det. */}
          {hasParamSupervisorForms && (
            <div className="mt-4 border-t border-gray-100 pt-4">
              <OfflineSupervisorReports online={online} />
            </div>
          )}

          {/* Online-only forms — render live state, so they open only online. */}
          {onlineOnlyActions.length > 0 && (
            <>
              {!online && (
                <p className="mt-3 text-xs text-gray-500">
                  These open when you&rsquo;re back online.
                </p>
              )}
              <div className="mt-2 space-y-2">
                {onlineOnlyActions.map((a) => (
                  <Link
                    key={a.href}
                    href={a.href}
                    className={
                      online
                        ? `block w-full rounded-lg bg-blue-600 px-4 py-3 text-center text-sm font-semibold text-white active:scale-[0.99] transition-transform ${TAP_ALWAYS}`
                        : `block w-full rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 text-center text-sm font-medium text-gray-600 active:scale-[0.99] transition-transform ${TAP_ALWAYS}`
                    }
                  >
                    {a.label}
                  </Link>
                ))}
              </div>
            </>
          )}
        </div>

        {/* Retry */}
        <div className="space-y-3 text-center">
          <button
            type="button"
            onClick={handleRetry}
            disabled={retrying}
            className={`w-full rounded-xl bg-gray-900 px-6 py-3 text-sm font-semibold text-white
                       hover:bg-gray-800 active:scale-95 transition-all
                       disabled:opacity-60 disabled:cursor-not-allowed ${TAP_ALWAYS}`}
          >
            {retrying ? 'Retrying…' : 'Retry now'}
          </button>
          <p className="text-xs text-gray-400">
            The app reconnects automatically when your connection is restored.
          </p>
        </div>
      </div>
    </div>
  )
}
