'use client'

// components/nav/breadcrumbs/ShellBreadcrumbs.tsx
//
// The one breadcrumb trail every dashboard page gets, mounted by
// app/dashboard/layout.tsx above the page. The steps come from the URL
// (lib/nav/breadcrumbs/build-trail.ts); pages refine them through
// BreadcrumbContext (a person's name instead of "Details", a custom path, or
// no trail at all).
//
// Pattern:
//   Home  /  Section  /  **Current page**
// Below `sm` Home is a house icon, and a trail longer than three steps
// collapses to
//   ⌂  /  …  /  **Current page**
// and tapping "…" shows the rest.
//
// The trail renders only after mount (EWIAPP-2B): the server's trail and the
// client's first one can differ (e.g. a different pathname between server and
// client), which React reports as a hydration mismatch. Registrations cannot
// cause it: they hydrate against the store's empty server snapshot. So the
// server sends a same-height empty placeholder; the real trail replaces it on mount.

import Link from 'next/link'
import { House } from 'lucide-react'
import { Fragment, useState, useSyncExternalStore } from 'react'
import { usePathname } from 'next/navigation'
import FavouriteStar from './FavouriteStar'
import PageShortcutsChip from '@/components/shortcuts/PageShortcutsChip'
import { buildTrail, type Crumb } from '@/lib/nav/breadcrumbs/build-trail'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useBreadcrumbRegistrations } from './BreadcrumbContext'
import { RecordPager } from './RecordPager'

const NAV_PADDING = 'px-4 sm:px-6 md:pr-12 pt-1 md:pt-3 print:hidden'

function noopSubscribe() {
  return () => {}
}

/** Where the trail came from — a shape for `data-trail`, never a label. */
type TrailSource = 'url' | 'items' | 'names'

export default function ShellBreadcrumbs({ homePath }: { homePath: string }) {
  // false on the server and during the hydration pass, true on every later
  // client render (so client-side navigations show the trail at once).
  const mounted = useSyncExternalStore(noopSubscribe, () => true, () => false)
  const pathname = usePathname() ?? ''
  const { names, items, hidden } = useBreadcrumbRegistrations(pathname)
  if (hidden) return null

  let crumbs = buildTrail({ pathname, homePath, names })
  let source: TrailSource = Object.keys(names).length > 0 ? 'names' : 'url'
  if (crumbs && items && items.length > 0) {
    crumbs = [crumbs[0], ...items]
    source = 'items'
  }
  if (!crumbs) return null

  // Same outer padding and one row of the trail (44px tap rows on phones, one
  // 20px text-sm line from `md`) so nothing below moves when the trail appears.
  if (!mounted) {
    return (
      <div aria-hidden="true" data-trail="placeholder" className={NAV_PADDING}>
        <div className="min-h-[44px] md:min-h-5" />
      </div>
    )
  }

  // Keyed by pathname so the "…" expansion resets on every navigation.
  return <Trail key={pathname} crumbs={crumbs} source={source} />
}

function Trail({ crumbs, source }: { crumbs: Crumb[]; source: TrailSource }) {
  const [expanded, setExpanded] = useState(false)
  const collapsible = crumbs.length > 3 && !expanded
  const lastIndex = crumbs.length - 1

  return (
    <nav aria-label="Breadcrumb" data-trail={`${crumbs.length}:${source}`} className={cn('flex items-center gap-3', NAV_PADDING)}>
      {/* One line on phones — the long steps truncate instead of wrapping, so
          the trail (and the pager beside it) cost a single row. Tapping "…"
          opts into the full, wrapping trail. */}
      <ol className={cn('flex min-w-0 flex-1 items-center gap-x-1.5 text-sm', expanded ? 'flex-wrap' : 'flex-nowrap sm:flex-wrap')}>
        {crumbs.map((crumb, i) => {
          const isLast = i === lastIndex
          // Below `sm`, hide everything between Home and the current page — the row
          // is one line and may share it with the "‹ 3 of 42 ›" pager.
          const hideOnPhone = collapsible && i > 0 && i < lastIndex
          return (
            <Fragment key={`${i}-${crumb.label}`}>
              <li className={cn('flex min-w-0 items-center', i === 0 && 'shrink-0', hideOnPhone && 'hidden sm:flex')}>
                {crumb.href && !isLast ? (
                  <Link
                    href={crumb.href}
                    className={cn(
                      TAP_MD,
                      'inline-flex items-center max-w-[11rem] sm:max-w-[18rem] truncate text-blue-600 hover:underline',
                      // The icon-only Home still needs a 44px-wide target on phones.
                      i === 0 && 'min-w-[44px] justify-center sm:min-w-0 sm:justify-start',
                    )}
                    title={crumb.label}
                  >
                    {i === 0 ? (
                      <>
                        {/* Phones get the house glyph instead of the word — the
                            first step is always Home, and the row is tight. */}
                        <House className="size-4 sm:hidden" aria-hidden="true" />
                        <span className="sr-only sm:not-sr-only sm:truncate">{crumb.label}</span>
                      </>
                    ) : (
                      <span className="truncate">{crumb.label}</span>
                    )}
                  </Link>
                ) : (
                  <span
                    className={cn(
                      'max-w-[14rem] sm:max-w-[24rem] truncate',
                      isLast ? 'text-gray-700 font-medium' : 'text-gray-500',
                    )}
                    aria-current={isLast ? 'page' : undefined}
                    title={crumb.label}
                  >
                    {crumb.label}
                  </span>
                )}
              </li>
              {!isLast && (
                <li aria-hidden="true" className={cn('shrink-0 text-gray-300', hideOnPhone && 'hidden sm:block')}>
                  /
                </li>
              )}
              {i === 0 && collapsible && (
                <>
                  <li className="shrink-0 sm:hidden">
                    <button
                      type="button"
                      onClick={() => setExpanded(true)}
                      aria-expanded={false}
                      className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center text-gray-500 hover:text-blue-600')}
                      aria-label={`Show ${crumbs.length - 2} hidden steps`}
                    >
                      …
                    </button>
                  </li>
                  <li aria-hidden="true" className="shrink-0 text-gray-300 sm:hidden">
                    /
                  </li>
                </>
              )}
            </Fragment>
          )
        })}
      </ol>
      {/* ☆/★ pins this page to Favourites (only where it has its own palette entry). */}
      <FavouriteStar />
      {/* `?` when this page has its own shortcuts (desktop only). */}
      <PageShortcutsChip />
      {/* "‹ 3 of 42 ›" when this record was opened from a list. */}
      <RecordPager />
    </nav>
  )
}
