'use client'

import { useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { MoreHorizontal } from 'lucide-react'
import {
  BOTTOM_PRIMARY_TABS, isTabActive, isMoreActive, TabBadge, portalTabHref,
} from './portal-nav-config'
import { usePortalBadges } from './PortalBadgeProvider'
import TabPendingIndicator from './TabPendingIndicator'
import { LazyDialog } from '@/components/ui/lazy-dialog'
import { useOptionalCmdK } from '@/components/cmdk/CmdKProvider'
import { cn } from '@/lib/utils'

// The "More" sheet (Radix Sheet) is code-split: this bar is in the portal layout,
// so a static import put Radix in First Load JS on every portal route. Do NOT
// import SupervisorsPortalMoreSheet statically here — a test guards it.
const loadMoreSheet = () => import('./SupervisorsPortalMoreSheet')

const slotBase =
  'relative flex flex-1 flex-col items-center justify-center gap-0.5 min-h-[44px] py-1.5 text-[10px] font-medium leading-tight'

export default function SupervisorsPortalBottomBar({ hiddenTabPaths = [] }: { hiddenTabPaths?: string[] }) {
  const pathname = usePathname()
  const params = useSearchParams()
  const { unreadNotifications, pendingRequests, expiringDocs, expiredDocs } = usePortalBadges()
  const [moreOpen, setMoreOpen] = useState(false)
  // Null outside a palette provider — the sheet then has no Search row.
  const cmdk = useOptionalCmdK()
  // Set by the sheet's Search row, consumed in onCloseAutoFocus: the palette must
  // not open while the sheet's focus trap is still live (two traps would fight).
  const searchAfterCloseRef = useRef(false)
  const moreActive = isMoreActive(pathname)
  // The launcher stands in for every badged tab folded into the sheet, so it
  // sums them — 201 Files is now badged too, and on a phone the tab is two
  // taps deep, which is precisely how a 600-document backlog stayed invisible.
  const moreBadge = pendingRequests + expiredDocs + expiringDocs

  return (
    <nav
      aria-label="Portal navigation"
      className="fixed inset-x-0 bottom-0 z-40 md:hidden border-t border-gray-200 bg-white pb-[env(safe-area-inset-bottom)]"
    >
      <div className="flex items-stretch">
        {BOTTOM_PRIMARY_TABS.filter((t) => !hiddenTabPaths.includes(t.basePath)).map((tab) => {
          const active = isTabActive(tab, pathname)
          const href = portalTabHref(tab, params)
          const Icon = tab.icon
          const badge = tab.isNotifications ? unreadNotifications : tab.isRequests ? pendingRequests : 0
          return (
            <Link
              key={tab.basePath}
              href={href}
              aria-current={active ? 'page' : undefined}
              className={cn(slotBase, active ? 'text-blue-700' : 'text-gray-500')}
            >
              <span className="relative">
                <Icon className="h-5 w-5" strokeWidth={active ? 2.4 : 2} />
                {badge > 0 && (
                  <span className="absolute -top-1.5 -right-2">
                    <TabBadge count={badge} label={tab.isNotifications ? 'unread' : 'pending'} />
                  </span>
                )}
              </span>
              <span className="inline-flex items-center gap-0.5">
                {tab.label}
                <TabPendingIndicator />
              </span>
            </Link>
          )
        })}

        {/* More launcher */}
        <button
          type="button"
          onClick={() => setMoreOpen(true)}
          aria-current={moreActive ? 'page' : undefined}
          aria-haspopup="dialog"
          aria-expanded={moreOpen}
          className={cn(slotBase, moreActive ? 'text-blue-700' : 'text-gray-500')}
        >
          <span className="relative">
            <MoreHorizontal className="h-5 w-5" strokeWidth={moreActive ? 2.4 : 2} />
            {moreBadge > 0 && (
              <span className="absolute -top-1.5 -right-2">
                <TabBadge count={moreBadge} label="items needing attention in More" />
              </span>
            )}
          </span>
          More
        </button>
      </div>

      <LazyDialog
        open={moreOpen}
        load={loadMoreSheet}
        role="dialog"
        label="More"
        onDismiss={() => setMoreOpen(false)}
        renderProps={({ restoreFocus }) => ({
          open: moreOpen, onOpenChange: setMoreOpen, hiddenTabPaths,
          onSearch: cmdk ? () => { searchAfterCloseRef.current = true } : undefined,
          onCloseAutoFocus: (e: Event) => {
            e.preventDefault()
            // Focus goes back to the More button first, so the palette records it
            // as the element to return to when it closes.
            restoreFocus()
            if (searchAfterCloseRef.current) {
              searchAfterCloseRef.current = false
              cmdk?.requestOpen()
            }
          },
        })}
      />
    </nav>
  )
}
