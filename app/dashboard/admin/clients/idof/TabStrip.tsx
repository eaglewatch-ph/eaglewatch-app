'use client'
import { Fragment, Suspense, use } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { NavBadge } from '@/components/nav/NavBadge'
import { tabForPath, tabCountSuffix, type IdofTab } from './tabs'
import { useNavBadgePromise } from '@/components/nav/NavBadgeContext'
import type { NavBadgeCounts } from '@/lib/nav/nav-badges'
import { tabItemClass } from '@/app/dashboard/admin/settings/tab-styles'
import { cn } from '@/lib/utils'
import { TAP_SELECT_LG } from '@/lib/ui/tap-target'

/**
 * The IDOF hub's tab strip. `tabs` is the already-filtered (visibleTabs)
 * plain-data list handed down from the server (hub)/layout.tsx — safe across
 * the RSC boundary because it carries no functions, only ids/labels/hrefs.
 * Active tab is derived from the pathname rather than passed in, so every
 * tab's own page.tsx doesn't need to compute or thread it.
 *
 * Switches at `lg`, not `md`: five tabs plus badges and the group divider
 * overflow a 768–1023px tablet, leaving the last tab (Augmentation) behind a
 * horizontal scroll nobody notices. Below `lg` the dropdown lists every tab.
 */
export function TabStrip({ tabs }: { tabs: IdofTab[] }) {
  const pathname = usePathname()
  const router = useRouter()
  const active = tabForPath(pathname)

  // One grid column per cell, left to right: [divider] tab [pill]. Computed up front so
  // the tablist (tabs only) and the pills (outside it) can pin to the same columns.
  let col = 1
  const cells = tabs.map((tab) => {
    const dividerCol = tab.groupStart ? col++ : null
    const tabCol = col++
    if (tab.badge) col++
    return { tab, tabCol, dividerCol }
  })

  return (
    <div className="mb-4">
      <div className="lg:hidden">
        {/* Below lg there is no room for pills, so each option carries its count in text ("Waiting on Accounting (6)"). The
            counts stream in; until they land (or if they never do) the options show the plain labels. */}
        <Suspense fallback={<TabSelect tabs={tabs} active={active} counts={null} onPick={(href) => router.push(href)} />}>
          <TabSelectWithCounts tabs={tabs} active={active} onPick={(href) => router.push(href)} />
        </Suspense>
      </div>
      {/* The strip is a plain grid row; the role="tablist" element inside it is
          `display: contents` and holds ONLY the tabs (plus the aria-hidden divider), so
          every required-owned child of the tablist is a tab. The count pills are links,
          not tabs, so they are siblings of the tablist, each pinned by an explicit grid
          column to the cell right after its own tab: same visual spot as before, while
          the tab-to-tab order stays a clean run of tabs and the pills follow it. */}
      <div className="hidden lg:grid grid-flow-col auto-cols-max border-b border-gray-200 overflow-x-auto">
        <div role="tablist" aria-label="IDOF hub tabs" className="contents">
          {cells.map(({ tab: t, tabCol, dividerCol }) => (
            <Fragment key={t.id}>
              {dividerCol !== null && (
                <span aria-hidden style={{ gridColumnStart: dividerCol, gridRowStart: 1 }} className="mx-1 self-center h-4 w-px bg-gray-300 shrink-0" />
              )}
              {/* tap-ok: this strip is `hidden lg:grid`, paired with the
                  `lg:hidden` <select> above — this Link never renders below lg. TAP_LG
                  would land here; declined because it's inert (and tabItemClass() is a
                  function-return className the guard can't see into to merge one in). */}
              <Link
                role="tab"
                aria-selected={active === t.id}
                href={t.href}
                style={{ gridColumnStart: tabCol, gridRowStart: 1 }}
                className={cn(tabItemClass(active === t.id), 'shrink-0')}
              >
                {t.label}
              </Link>
            </Fragment>
          ))}
        </div>
        {/* The count is a SIBLING of the tab link, never inside it: a count that links
            (to the filtered list) would nest an <a> in an <a>. The tab itself still goes
            to the tab's own href. */}
        {cells.map(({ tab: t, tabCol }) =>
          t.badge ? (
            <span
              key={t.id}
              data-tab-badge={t.id}
              style={{ gridColumnStart: tabCol + 1, gridRowStart: 1 }}
              className="-ml-2 mr-3 self-center inline-flex shrink-0"
            >
              <Suspense fallback={null}>
                <NavBadge source={t.badge} cappedSource={t.badgeCappedSource} noun={t.badgeNoun} href={t.badgeHref} />
              </Suspense>
            </span>
          ) : null,
        )}
      </div>
    </div>
  )
}

type SelectProps = { tabs: IdofTab[]; active: string; counts: NavBadgeCounts | null; onPick: (href: string) => void }

function TabSelect({ tabs, active, counts, onPick }: SelectProps) {
  return (
    <select
      aria-label="Select tab"
      value={active}
      onChange={(e) => {
        const tab = tabs.find((t) => t.id === e.target.value)
        if (tab) onPick(tab.href)
      }}
      className={cn(TAP_SELECT_LG, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base lg:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
    >
      {tabs.map((t) => (
        <option key={t.id} value={t.id}>{t.label}{tabCountSuffix(t, counts)}</option>
      ))}
    </select>
  )
}

function TabSelectWithCounts({ tabs, active, onPick }: Omit<SelectProps, 'counts'>) {
  const promise = useNavBadgePromise()
  if (!promise) return <TabSelect tabs={tabs} active={active} counts={null} onPick={onPick} />
  return <ResolvedTabSelect promise={promise} tabs={tabs} active={active} onPick={onPick} />
}

function ResolvedTabSelect({ promise, ...rest }: Omit<SelectProps, 'counts'> & { promise: Promise<NavBadgeCounts> }) {
  return <TabSelect {...rest} counts={use(promise)} />
}
