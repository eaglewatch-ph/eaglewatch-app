'use client'

// components/nav/SupervisorsPortalMoreSheet.tsx
// The phone bottom bar's "More" sheet. Loaded on first open through LazyDialog
// (SupervisorsPortalBottomBar) so Radix stays out of the portal's First Load JS.

import Link from 'next/link'
import { Search } from 'lucide-react'
import { usePathname, useSearchParams } from 'next/navigation'
import {
  MORE_SECTIONS, isTabActive, TabBadge, portalTabHref, DOC201_EXPIRED_BADGE_LABEL, DOC201_EXPIRING_BADGE_LABEL,
} from './portal-nav-config'
import { usePortalBadges } from './PortalBadgeProvider'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription, SheetClose } from '@/components/ui/sheet'
import { cn } from '@/lib/utils'

export default function SupervisorsPortalMoreSheet({
  open, onOpenChange, hiddenTabPaths, onCloseAutoFocus, onSearch,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  hiddenTabPaths: string[]
  /** Where focus goes on close (LazyDialog's opener; the More button is no Radix trigger). */
  onCloseAutoFocus?: (e: Event) => void
  /**
   * Present when a command palette exists: shows a "Search" row. It is an action,
   * not a tab — deliberately NOT in MORE_TABS (badges, active state and
   * isMoreActive all iterate that list). The row closes the sheet; the caller
   * opens the palette only once the sheet's focus trap has released.
   */
  onSearch?: () => void
}) {
  const pathname = usePathname()
  const params = useSearchParams()
  const { pendingRequests, expiringDocs, expiredDocs } = usePortalBadges()

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      {/* Bounded to the viewport so 12 rows never push the header and close off a short phone; the list
            scrolls inside. dvh where supported; browsers that have cascade layers but not dvh (Chromium /
            Android WebView 99-107, Firefox 97-100) get the vh height instead (viewport-height-units.test.ts
            opt-out). Not iOS < 15.4: Safari shipped layers and dvh together, and Tailwind 4 puts every
            utility in @layer, so there neither class applies. */}
      <SheetContent
        side="bottom"
        /* vh-ok: fallback for browsers with cascade layers but no dvh (Chromium/WebView 99-107, Firefox 97-100) */
        className="rounded-t-2xl max-h-[85vh] supports-[height:100dvh]:max-h-[85dvh]"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <SheetHeader>
          <SheetTitle>More</SheetTitle>
          <SheetDescription className="sr-only">Additional supervisors portal sections</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 overflow-y-auto overscroll-contain px-2 pb-2" data-testid="more-sheet-list">
          {onSearch && (
            <SheetClose asChild>
              <button
                type="button"
                onClick={onSearch}
                className="flex w-full items-center gap-3 rounded-lg px-3 min-h-[48px] text-sm font-medium text-gray-700 hover:bg-gray-50"
              >
                <Search className="h-5 w-5 shrink-0" aria-hidden="true" />
                <span className="flex-1 text-left">Search</span>
              </button>
            </SheetClose>
          )}
          {MORE_SECTIONS.map((section) => {
            const tabs = section.tabs.filter((t) => !hiddenTabPaths.includes(t.basePath))
            if (tabs.length === 0) return null
            return (
              <section key={section.label}>
                <h3 className="px-3 pt-3 pb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{section.label}</h3>
                {tabs.map((tab) => {
                  const active = isTabActive(tab, pathname)
                  const href = portalTabHref(tab, params)
                  const Icon = tab.icon
                  return (
                    <SheetClose asChild key={tab.basePath}>
                      <Link
                        href={href}
                        aria-current={active ? 'page' : undefined}
                        className={cn(
                          'flex items-center gap-3 rounded-lg px-3 min-h-[48px] text-sm font-medium',
                          active ? 'bg-info-bg text-info-fg' : 'text-foreground hover:bg-muted',
                        )}
                      >
                        <Icon className="h-5 w-5 shrink-0" />
                        <span className="flex-1">{tab.label}</span>
                        {tab.isRequests && <TabBadge count={pendingRequests} label="pending" />}
                        {tab.isDoc201 && (
                          <span className="flex items-center gap-1">
                            <TabBadge count={expiredDocs} label={DOC201_EXPIRED_BADGE_LABEL} />
                            <TabBadge count={expiringDocs} tone="amber" label={DOC201_EXPIRING_BADGE_LABEL} />
                          </span>
                        )}
                      </Link>
                    </SheetClose>
                  )
                })}
              </section>
            )
          })}
        </div>
      </SheetContent>
    </Sheet>
  )
}
