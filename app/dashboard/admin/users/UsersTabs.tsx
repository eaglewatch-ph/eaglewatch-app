// app/dashboard/admin/users/UsersTabs.tsx
'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2 } from 'lucide-react'
import SectionJumpBar, { type JumpSection } from './SectionJumpBar'
import { useLinkedRows } from './LinkedRows'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type TabKey = 'pending' | 'active'

/** This page's address with the tab set, hash kept. */
function urlForTab(tab: TabKey): string {
  const url = new URL(window.location.href)
  if (tab === 'active') url.searchParams.set('tab', 'active')
  else url.searchParams.delete('tab')
  return `${url.pathname}${url.search}${url.hash}`
}

/**
 * Splits Manage Users into two tabs so accounts that can't use the app yet are
 * clearly separated from those that can:
 *
 *  - "Pending access" (default landing) — Unlinked + Pending profile. Accounts
 *    that signed up but aren't linked to an employee, so they have no working
 *    access. This is where the admin's triage work lives, hence it's first.
 *  - "Active accounts" — Admin + Linked + Multiple logins (a login turned off
 *    can't sign in; returned people in that state are listed first).
 *
 * A hash change (the global user search, a shared link) switches to the owning
 * tab, then scrolls the now-visible section into view. Once read, both panels
 * stay mounted (the inactive one is `hidden`).
 *
 * The Active panel is large, so the page reads it only for `?tab=active`. Shown
 * without it, this component navigates there (keeping the hash, which the server
 * never sees). The URL follows the tab afterwards without another read.
 */
export default function UsersTabs({
  pendingLabel,
  pendingCount,
  pendingCaption,
  pendingSections,
  pendingPanel,
  activeLabel,
  activeCount,
  activeCaption,
  activeSections,
  activePanel,
  activeLoaded,
  anchorTab,
  focusRowId = null,
}: {
  pendingLabel: string
  pendingCount: number
  pendingCaption: string
  /** `rowIds`: the section's accounts, so a just-linked one leaves its counts too. */
  pendingSections: Array<JumpSection & { rowIds?: string[] }>
  pendingPanel: ReactNode
  activeLabel: string
  activeCount: number
  activeCaption: string
  activeSections: JumpSection[]
  activePanel: ReactNode
  /** The server read the Active panel (`?tab=active`). False: `activePanel` and `activeSections` are empty. */
  activeLoaded: boolean
  /** anchor id → owning tab, so a hash deep-link selects the right tab first. */
  anchorTab: Record<string, TabKey>
  /** An account row the page was opened for (?login=): a bare section hash then scrolls to that row, not just the section. */
  focusRowId?: string | null
}) {
  const [tab, setTab] = useState<TabKey>(activeLoaded ? 'active' : 'pending')
  const router = useRouter()
  const loadedRef = useRef(activeLoaded)
  useEffect(() => { loadedRef.current = activeLoaded }, [activeLoaded])
  // The scroll a hash asked for before its panel was read.
  const awaiting = useRef<string | null>(null)
  const [scrollTarget, setScrollTarget] = useState<string | null>(null)
  // The notice's row (focusRowId) is the scroll target once, on arrival; later bare-section hashes (the global search) go to their section.
  const rowTargetDone = useRef<string | null>(null)

  // Deep-link support: when the URL hash points at a section (set by the global
  // search or a shared link), select the owning tab and queue a scroll. Runs on
  // mount and on every subsequent hashchange.
  useEffect(() => {
    function syncFromHash() {
      const id = decodeURIComponent(window.location.hash.slice(1))
      if (!id) return
      // '<section>/<profileId>' targets one account row inside a section.
      const owner = anchorTab[id.split('/')[0]]
      if (owner) setTab(owner)
      const target = focusRowId && rowTargetDone.current !== focusRowId && !id.includes('/') ? `${id}/${focusRowId}` : id
      const unread = owner === 'active' && !loadedRef.current
      awaiting.current = unread ? target : null
      if (!unread) setScrollTarget(target)
    }
    syncFromHash()
    window.addEventListener('hashchange', syncFromHash)
    return () => window.removeEventListener('hashchange', syncFromHash)
  }, [anchorTab, focusRowId])

  useEffect(() => {
    if (!activeLoaded || !awaiting.current) return
    setScrollTarget(awaiting.current)
    awaiting.current = null
  }, [activeLoaded])

  // Shown but not read (a tap on the tab, an old '#multiple-logins' link, a repaint after the URL had left it): read it now.
  useEffect(() => {
    if (tab === 'active' && !activeLoaded) router.replace(urlForTab('active'), { scroll: false })
  }, [tab, activeLoaded, router])

  // Once it is here the URL follows the tab, written shallow (h22): switching is instant, a reload on "Pending access" leaves the
  // Active accounts unread, and the repaint after an action on an Active row keeps them.
  useEffect(() => {
    if (!activeLoaded) return
    const next = urlForTab(tab)
    const { pathname, search, hash } = window.location
    if (next !== `${pathname}${search}${hash}`) window.history.replaceState(null, '', next)
  }, [tab, activeLoaded])

  function chooseTab(key: TabKey) {
    awaiting.current = null
    // A hash left over from the other tab would bring that tab back at the next repaint, and on a reload.
    const owner = anchorTab[decodeURIComponent(window.location.hash.slice(1)).split('/')[0]]
    if (owner && owner !== key) window.history.replaceState(null, '', window.location.pathname + window.location.search)
    setTab(key)
  }

  // Scroll AFTER the tab switch is committed (the target lives in a panel that
  // was `hidden` until this render), so scrollIntoView has a laid-out element.
  useEffect(() => {
    if (!scrollTarget) return
    const [sectionId, profileId] = scrollTarget.split('/')
    // The row exists twice (table + phone card); take the one that is laid out.
    const rowEl = profileId
      ? Array.from(document.querySelectorAll<HTMLElement>(`[data-account-row="${CSS.escape(profileId)}"]`)).find((n) => n.offsetParent !== null)
      : undefined
    const el = rowEl ?? document.getElementById(sectionId)
    if (el) {
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      // A row has no scroll margin (the section does): centre it so the sticky toolbar cannot cover it.
      el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: rowEl ? 'center' : 'start' })
    }
    if (profileId && profileId === focusRowId) rowTargetDone.current = profileId
    setScrollTarget(null)
  }, [tab, scrollTarget, focusRowId])

  const hidden = useLinkedRows()?.hidden
  const gone = (ids: string[] | undefined) => ids?.filter((id) => hidden?.has(id)).length ?? 0
  const livePending = useMemo(
    () => pendingSections.map((s) => ({ ...s, count: s.count - (s.rowIds?.filter((id) => hidden?.has(id)).length ?? 0) })),
    [pendingSections, hidden],
  )

  const tabs: { key: TabKey; label: string; count: number }[] = [
    { key: 'pending', label: pendingLabel, count: pendingCount - pendingSections.reduce((n, s) => n + gone(s.rowIds), 0) },
    { key: 'active', label: activeLabel, count: activeCount },
  ]
  const sections = tab === 'pending' ? livePending : activeSections
  const caption = tab === 'pending' ? pendingCaption : activeCaption

  return (
    <>
      {/* Sticky tab toolbar (replaces the old standalone jump bar's sticky
          slot): tab buttons on top, the active tab's section chips below. */}
      <div className="sticky top-12 z-30 -mx-4 mb-3 border-y border-gray-200 bg-white/95 px-4 py-2 backdrop-blur supports-[backdrop-filter]:bg-white/80 md:top-0 md:-mx-6 md:mb-6 md:px-6 md:py-2.5">
        <div role="tablist" aria-label="User account groups" className="flex flex-wrap items-center gap-2">
          {tabs.map((t) => {
            const isActive = tab === t.key
            const reading = t.key === 'active' && isActive && !activeLoaded
            return (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={isActive}
                aria-busy={reading}
                onClick={() => chooseTab(t.key)}
                className={cn(TAP_MD, `inline-flex items-center gap-2 rounded-lg border px-3.5 py-1.5 text-sm font-medium transition-colors ${
                  isActive
                    ? 'border-blue-300 bg-blue-50 text-blue-700'
                    : 'border-gray-300 bg-white text-gray-600 hover:bg-gray-50'
                }`)}
              >
                {t.label}
                <span
                  className={`rounded-full px-1.5 text-[11px] font-semibold tabular-nums ${
                    isActive ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-500'
                  }`}
                >
                  {reading ? <Loader2 className="my-0.5 size-3 animate-spin" aria-hidden="true" /> : t.count}
                </span>
              </button>
            )
          })}
        </div>
        <p className="mt-2 hidden text-xs text-gray-500 md:block">{caption}</p>
        {/* The height of the chip row, so it does not jump when the Active chips arrive. */}
        <div className="mt-2 min-h-11 md:min-h-[26px]">
          <SectionJumpBar sections={sections} embedded />
        </div>
      </div>

      {/* The inactive panel is hidden, not unmounted, so cross-tab search
          deep-links still resolve their target element. The scroll margin
          belongs to the sticky toolbar above, so it is set here for every section:
          phone = shell bar (48px) + toolbar, caption hidden (~114px),
          desktop = the toolbar alone (~114px). */}
      <div className="[&_section[id]]:scroll-mt-44 md:[&_section[id]]:scroll-mt-32">
        <div hidden={tab !== 'pending'}>{pendingPanel}</div>
        <div hidden={tab !== 'active'}>
          {activeLoaded ? activePanel : (
            <p role="status" className="py-12 text-center text-sm text-muted-foreground">Loading active accounts…</p>
          )}
        </div>
      </div>
    </>
  )
}
