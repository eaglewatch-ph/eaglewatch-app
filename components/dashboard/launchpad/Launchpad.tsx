// components/dashboard/launchpad/Launchpad.tsx
// Client Launchpad — hydrates from server-fetched counts then refreshes
// every 60s via getLaunchpadCounts. Composes the four building blocks:
// QuickActionRow, PowerUserRow, RecentsPanel, SectionTileGrid.
//
// Also owns the collapsible section wrapper. We deliberately do NOT use
// the Phase-1 <DashboardSection> primitive because its SectionKey union
// + 4-col card-grid body don't fit a non-classification, free-form
// Launchpad. Collapse state persists to `dashboard_user_prefs.section_state`
// under the key `'launchpad'` via setLaunchpadCollapsed.
//
// Section F1 + G of V3 Admin Dashboard Phase 2.

'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { getLaunchpadCounts } from '@/lib/dashboard/actions/launchpad'
import { setLaunchpadCollapsed } from '@/lib/dashboard/actions/launchpad-prefs'
import { captureExceptionLazy } from '@/lib/monitoring/sentry-lazy'
import { startBackoffPoll } from '@/lib/ui/backoff-poll'
import QuickActionRow from './QuickActionRow'
import PowerUserRow from './PowerUserRow'
import RecentsPanel from './RecentsPanel'
import SectionTileGrid from './SectionTileGrid'
import MySitesPanel, { type PinnedDetachment } from './MySitesPanel'
import type { LaunchpadCounts, AdminAccess } from '@/lib/dashboard/launchpad/types'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

interface Props {
  initialCounts: LaunchpadCounts
  access: AdminAccess
  initialCollapsed: boolean
  /** Whether the user has ever explicitly set the launchpad collapse state.
   *  When false AND viewport is mobile, the Launchpad default-collapses on
   *  first mount (and persists, so subsequent visits respect the choice). */
  hasPreference?: boolean
  /** Pinned detachments for the "My Sites" panel. Resolved server-side in
   *  LaunchpadShell so we render them on first paint without a client fetch. */
  pinnedSites?: PinnedDetachment[]
  // Server-computed (LaunchpadShell) — never seed either counts/now state
  // below from Date.now() here, or the server HTML and the device clock can
  // disagree and fail hydration. The interval below still ticks both live.
  initialCountsAt: number
}

const POLL_INTERVAL_MS = 60_000
const MOBILE_BREAKPOINT_QUERY = '(max-width: 767px)'

export default function Launchpad({ initialCounts, access, initialCollapsed, hasPreference = true, pinnedSites = [], initialCountsAt }: Props) {
  const [counts, setCounts] = useState<LaunchpadCounts>(initialCounts)
  // epoch seconds; bumped every time counts update successfully so
  // <SectionTileGrid> can mute the subtitle when the last refresh is stale.
  const [countsAt, setCountsAt] = useState<number>(() => initialCountsAt)
  // epoch seconds "now", compared against countsAt for staleness — ticks
  // independently of whether the poll below succeeds.
  const [nowS, setNowS] = useState<number>(() => initialCountsAt)
  const [collapsed, setCollapsed] = useState(initialCollapsed)
  const [, startTransition] = useTransition()
  /** Set by toggle(): a deferred mobile-default write must not overwrite it. */
  const userToggledRef = useRef(false)

  useEffect(() => {
    const i = setInterval(() => setNowS(Math.floor(Date.now() / 1000)), POLL_INTERVAL_MS)
    return () => clearInterval(i)
  }, [])

  useEffect(() => {
    // `getLaunchpadCounts` degrades per-tile failures to null inside its own
    // envelope, but that only covers failures INSIDE the action body. A server
    // action whose id went stale after a deploy rejects at the transport layer
    // before the body ever runs, and the bare `await` inside the old
    // setInterval let that escape as an unhandled rejection every 60s for the
    // life of the tab — Sentry EWIAPP-D. See lib/ui/poll-health.ts.
    const stop = startBackoffPoll({
      baseMs: POLL_INTERVAL_MS,
      run: async () => {
        const result = await getLaunchpadCounts()
        if ('ok' in result && result.ok) {
          setCounts(result.data)
          setCountsAt(Math.floor(Date.now() / 1000))
        }
      },
      onFirstFailure: (err) => {
        void captureExceptionLazy(err, {
          level: 'warning',
          tags: { poll_failure: 'launchpad-counts' },
        })
      },
    })
    return stop
  }, [])

  // Mobile-first default-collapse: when the user has NO prior preference
  // recorded AND the viewport is mobile (<768px), collapse on first mount
  // and persist. Once persisted, hasPreference will be true on subsequent
  // visits and this branch becomes a no-op.
  useEffect(() => {
    if (hasPreference) return
    if (typeof window === 'undefined') return
    const isMobile = window.matchMedia?.(MOBILE_BREAKPOINT_QUERY).matches ?? false
    if (!isMobile) return
    if (collapsed) return // already collapsed; nothing to do
    setCollapsed(true)
    // Persist once the page has finished streaming in (lib/ui/stream-settled.ts)
    // — unless the user has toggled by then: their choice is already saved and
    // this default must not overwrite it.
    let cancelled = false
    void whenStreamSettled().then(() => {
      if (cancelled || userToggledRef.current) return
      startTransition(() => {
        void setLaunchpadCollapsed(true)
      })
    })
    return () => { cancelled = true }
    // Intentionally only runs on mount — hasPreference is a server-rendered
    // snapshot and shouldn't re-trigger this effect after the persist round-trip.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function toggle() {
    userToggledRef.current = true
    const next = !collapsed
    setCollapsed(next) // optimistic
    startTransition(() => {
      void setLaunchpadCollapsed(next)
    })
  }

  return (
    <section
      id="launchpad"
      className="bg-white border border-gray-200 border-l-4 border-l-indigo-500 rounded-lg mb-2.5 mt-4"
    >
      <button
        type="button"
        onClick={toggle}
        aria-expanded={!collapsed}
        aria-controls="launchpad-body"
        className={cn('w-full flex items-center gap-3 px-4 py-3 bg-gray-50 rounded-t-md text-left hover:bg-gray-100 sticky top-0 z-10', TAP_MD)}
      >
        <span aria-hidden="true" className="text-xs text-gray-600 w-4 text-center">
          {collapsed ? '▸' : '▾'}
        </span>
        <span className="text-sm font-bold text-gray-900 flex items-center gap-2 shrink-0">
          <span aria-hidden="true">⚡</span>Launchpad
        </span>
        <span className="text-xs text-gray-500 flex-1 text-right">
          Quick actions · recents · jump to a destination
        </span>
      </button>
      {!collapsed && (
        <div
          id="launchpad-body"
          className="p-3.5 bg-gray-50/50 rounded-b-md space-y-6"
        >
          <section>
            <h3 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-2">Quick Action</h3>
            <QuickActionRow access={access} />
          </section>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            <section>
              <h3 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-2">Power-User</h3>
              <PowerUserRow access={access} />
            </section>
            <section>
              <h3 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-2">Recents</h3>
              <RecentsPanel />
            </section>
            <section>
              <h3 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-2 flex items-center gap-1.5">
                <span aria-hidden>📍</span>My Sites
              </h3>
              <MySitesPanel pinned={pinnedSites} />
            </section>
          </div>

          <section>
            <h3 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 mb-2">Jump to destination</h3>
            <SectionTileGrid access={access} counts={counts} countsAt={countsAt} nowS={nowS} />
          </section>
        </div>
      )}
    </section>
  )
}
