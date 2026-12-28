'use client'

import { Suspense } from 'react'
import { usePathname } from 'next/navigation'
import MenuLink from './MenuLink'
import TabPendingIndicator from './TabPendingIndicator'
import { NavBadge } from './NavBadge'
import { LiveCountBadge } from './LiveCountBadge'
import { TAP } from '@/lib/ui/tap-target'
import type { LiveCountKey } from '@/lib/nav/nav-count'
import { isNavLinkActive } from '@/lib/nav/active'
import type { NavBadgeCappedKey, NavBadgeCountKey } from '@/lib/nav/nav-badges'

interface NavItemProps {
  href: string
  /** Where the link goes when that differs from `href` (a hub entry opening the first tab
   *  the viewer can use). `href` alone drives the highlight. */
  target?: string
  label: string
  icon: React.ReactNode
  /** Additional path prefixes that should also light up this item as active */
  matchPrefixes?: string[]
  /** Path prefixes that must NOT light this item even when `href` /
   *  `matchPrefixes` cover them — a sub-tree another sidebar item owns. */
  excludePrefixes?: string[]
  /** When true, only light up on exact href match — suppresses the default
   *  startsWith(href+'/') behaviour. Use when href is a prefix of sibling
   *  routes and the item should only be active on its own page. */
  exactMatch?: boolean
  /** Which streamed count feeds this item's badge. The number arrives from the
   *  NavBadgeContext promise, NOT as a prop — the sidebar renders before any
   *  count exists. Omit for items with no badge. */
  badgeSource?: NavBadgeCountKey
  /** Noun for the badge aria-label, e.g. "overdue" → "6 overdue". Default "pending". */
  badgeNoun?: string
  /** A 0/1 count key: when 1 the pill reads "N+" (the count is a lower bound). */
  badgeCappedSource?: NavBadgeCappedKey
  /** Badge colour. 'red' = alert (default), 'gray' = neutral at-a-glance count. */
  badgeTone?: 'red' | 'gray'
  /** When set, the badge keeps itself current after its first value lands. Without `badgeSource` it is the only source. */
  liveBadgeSource?: LiveCountKey
}

export default function NavItem({ href, target, label, icon, matchPrefixes, excludePrefixes, exactMatch, badgeSource, badgeNoun, badgeCappedSource, badgeTone, liveBadgeSource }: NavItemProps) {
  const pathname = usePathname()
  const isActive = isNavLinkActive(pathname, { href, exactMatch, matchPrefixes, excludePrefixes })

  return (
    <MenuLink
      href={target ?? href}
      aria-current={isActive ? 'page' : undefined}
      className={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors ${TAP} ${
        isActive
          ? 'bg-blue-50 text-blue-700'
          : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900'
      }`}
    >
      <span className="w-5 h-5 flex-shrink-0">{icon}</span>
      <span className="flex-1">{label}</span>
      {/* fallback={null} is the point: the link is complete and clickable in
          the first byte, and the pill appears when the counts wave resolves.
          A skeleton here would flash a placeholder on every page load for a
          number that decorates the item rather than defines it. */}
      {badgeSource && (
        <Suspense fallback={null}>
          <NavBadge
            source={badgeSource}
            liveSource={liveBadgeSource}
            cappedSource={badgeCappedSource}
            noun={badgeNoun ?? 'pending'}
            tone={badgeTone ?? 'red'}
          />
        </Suspense>
      )}
      {/* A live source alone: no server count, the badge reads it after mount. */}
      {!badgeSource && liveBadgeSource && (
        <LiveCountBadge initialCount={null} source={liveBadgeSource} noun={badgeNoun ?? 'pending'} tone={badgeTone ?? 'red'} fetchOnMount />
      )}
      <TabPendingIndicator />
    </MenuLink>
  )
}
