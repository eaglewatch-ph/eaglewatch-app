'use client'

import { useState } from 'react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { ChevronDown } from 'lucide-react'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import {
  TOP_STRIP_TABS, GUIDE_TAB, PORTAL_GROUPS, isTabActive, TabBadge, portalTabHref,
  DOC201_EXPIRED_BADGE_LABEL, DOC201_EXPIRING_BADGE_LABEL, attentionCount, ATTENTION_BADGE_LABEL, type PortalTab,
} from './portal-nav-config'
import { usePortalBadges } from './PortalBadgeProvider'
import TabPendingIndicator from './TabPendingIndicator'

const itemClass = (on: boolean) =>
  `px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap inline-flex items-center gap-1.5 ${
    on ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground hover:border-border'
  }`

/**
 * Desktop / tablet navigation (hidden on mobile: the bottom bar takes over <md). Row 1 is the groups (PORTAL_GROUPS),
 * buttons that list their tabs in row 2 without navigating. Row 2 opens on the current page's group and falls
 * back to it after a navigation. Counts come from PortalBadgeProvider so we poll once for both bars.
 */
export default function SupervisorsPortalTabBar({ hiddenTabPaths = [] }: { hiddenTabPaths?: string[] }) {
  const pathname = usePathname()
  const params = useSearchParams()
  const { unreadNotifications, pendingRequests, expiringDocs, expiredDocs } = usePortalBadges()

  // The pressed group counts only on the page it was pressed on.
  const [pressed, setPressed] = useState<{ path: string; group: string } | null>(null)
  if (pressed && pressed.path !== pathname) setPressed(null)

  const tabs = TOP_STRIP_TABS.filter((t) => !hiddenTabPaths.includes(t.basePath))
  const current = tabs.find((t) => isTabActive(t, pathname))?.nav
  const open = (pressed?.path === pathname ? pressed.group : null) ?? PORTAL_GROUPS.find(([key]) => key === current)?.[0] ?? null
  const row2 = tabs.filter((t) => t.nav === open)

  const badges = (tab: PortalTab) => (
    <>
      {tab.isNotifications && <TabBadge count={unreadNotifications} label="unread" />}
      {tab.isRequests && <TabBadge count={pendingRequests} label="pending" />}
      {/* Rose = the standing expired backlog, amber = expiring inside the window. Expired leads because it is the
          bigger, older number at almost every site. */}
      {tab.isDoc201 && (
        <span className="inline-flex items-center gap-1">
          <TabBadge count={expiredDocs} label={DOC201_EXPIRED_BADGE_LABEL} />
          <TabBadge count={expiringDocs} tone="amber" label={DOC201_EXPIRING_BADGE_LABEL} />
        </span>
      )}
    </>
  )

  const link = (tab: PortalTab) => {
    const active = isTabActive(tab, pathname)
    return (
      <Link key={tab.basePath} href={portalTabHref(tab, params)} aria-current={active ? 'page' : undefined} className={itemClass(active)}>
        {tab.desktopLabel ?? tab.label}
        {badges(tab)}
        {!tab.isNotifications && <TabPendingIndicator />}
      </Link>
    )
  }

  return (
    <nav aria-label="Portal sections" className="hidden md:block border-b border-border bg-card px-4 md:px-6">
      <div className="flex items-center">
        {/* relative: the scroller is the containing block for anything absolute
            inside a tab, so its overflow-x actually clips it (see TabBadge). */}
        <div className="relative flex min-w-0 flex-1 items-center gap-0.5 -mb-px overflow-x-auto">
          {tabs.filter((t) => t.nav === 'today').map(link)}
          {PORTAL_GROUPS.map(([key, label]) => {
            const members = tabs.filter((t) => t.nav === key)
            if (members.length === 0) return null
            const expanded = open === key
            const sum = attentionCount(members, { pendingRequests, expiredDocs })
            return (
              <button
                key={key}
                type="button"
                aria-expanded={expanded}
                aria-controls="portal-subnav"
                aria-current={current === key ? 'true' : undefined}
                onClick={() => setPressed({ path: pathname, group: key })}
                className={`${itemClass(current === key)} ${expanded ? 'bg-muted' : ''}`}
              >
                {label}
                {!expanded && <TabBadge count={sum} label={ATTENTION_BADGE_LABEL} />}
                <ChevronDown aria-hidden="true" className={`h-4 w-4 shrink-0 transition-transform ${expanded ? 'rotate-180' : ''}`} />
              </button>
            )
          })}
          {tabs.filter((t) => t.nav === 'inbox').map(link)}
        </div>
        {/* Pinned outside the scroller: the guide is help, and help must not scroll out of sight. */}
        <span className="ml-2 -mb-px flex shrink-0">{link(GUIDE_TAB)}</span>
      </div>
      {/* Same background as the open group's button, so the two read as one piece. */}
      <div id="portal-subnav" hidden={row2.length === 0} className="bg-muted">
        {/* Keyed by group: each opens at its left edge and is measured afresh. relative: as in row 1 (see TabBadge). */}
        <ScrollHintRow key={open} className="relative flex items-center gap-0.5">
          {row2.map(link)}
        </ScrollHintRow>
      </div>
    </nav>
  )
}
