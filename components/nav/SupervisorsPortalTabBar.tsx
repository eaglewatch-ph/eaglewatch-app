'use client'

import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import {
  TOP_STRIP_TABS, GUIDE_TAB, isTabActive, TabBadge, portalTabHref,
  DOC201_EXPIRED_BADGE_LABEL, DOC201_EXPIRING_BADGE_LABEL,
} from './portal-nav-config'
import { usePortalBadges } from './PortalBadgeProvider'
import TabPendingIndicator from './TabPendingIndicator'

/**
 * Desktop / tablet TOP tab strip (hidden on mobile — the bottom bar takes
 * over <md). Counts come from PortalBadgeProvider so we poll once for both
 * bars. `detachmentIds` is consumed by the provider in the layout, not here.
 */
export default function SupervisorsPortalTabBar({ hiddenTabPaths = [] }: { hiddenTabPaths?: string[] }) {
  const pathname = usePathname()
  const params = useSearchParams()
  const { unreadNotifications, pendingRequests, expiringDocs, expiredDocs } = usePortalBadges()

  return (
    <div className="hidden md:flex items-center border-b border-gray-200 bg-white px-4 md:px-6">
      {/* relative: the scroller is the containing block for anything absolute
          inside a tab, so its overflow-x actually clips it (see TabBadge). */}
      <div className="relative flex min-w-0 flex-1 items-center gap-0.5 -mb-px overflow-x-auto">
        {TOP_STRIP_TABS.filter((t) => !hiddenTabPaths.includes(t.basePath)).map((tab) => {
          const active = isTabActive(tab, pathname)
          const href = portalTabHref(tab, params)
          return (
            <Link
              key={tab.basePath}
              href={href}
              className={`px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap inline-flex items-center gap-1.5 ${
                active
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300'
              }`}
            >
              {tab.desktopLabel ?? tab.label}
              {tab.isNotifications && <TabBadge count={unreadNotifications} label="unread" />}
              {tab.isRequests && <TabBadge count={pendingRequests} label="pending" />}
              {/* Rose = the standing expired backlog, amber = expiring inside
                  the window. Expired leads because it is the bigger, older
                  number at almost every site — and because counting only the
                  next 30 days made the worst sites look the calmest. */}
              {tab.isDoc201 && (
                <span className="inline-flex items-center gap-1">
                  <TabBadge count={expiredDocs} label={DOC201_EXPIRED_BADGE_LABEL} />
                  <TabBadge count={expiringDocs} tone="amber" label={DOC201_EXPIRING_BADGE_LABEL} />
                </span>
              )}
              {!tab.isNotifications && <TabPendingIndicator />}
            </Link>
          )
        })}
      </div>
      {/* Pinned outside the scroller: the guide is help, and help must not scroll out of sight. */}
      <Link
        href={portalTabHref(GUIDE_TAB, params)}
        aria-current={isTabActive(GUIDE_TAB, pathname) ? 'page' : undefined}
        className={`ml-2 shrink-0 px-4 py-3 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap inline-flex items-center gap-1.5 ${
          isTabActive(GUIDE_TAB, pathname)
            ? 'border-blue-600 text-blue-700'
            : 'border-transparent text-gray-500 hover:text-gray-800 hover:border-gray-300'
        }`}
      >
        {GUIDE_TAB.desktopLabel ?? GUIDE_TAB.label}
        <TabPendingIndicator />
      </Link>
    </div>
  )
}
