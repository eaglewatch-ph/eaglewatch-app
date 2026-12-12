'use client'

import { usePathname, useSearchParams } from 'next/navigation'
import { TAP } from '@/lib/ui/tap-target'
import { isFavouriteActive } from '@/lib/nav/favourite-match'
import MenuLink from './MenuLink'
import TabPendingIndicator from './TabPendingIndicator'
import { navIcon } from './nav-icons'
import { useFavourites } from './FavouritesProvider'
import { useMobileNav } from './MobileNavContext'

/** The person's favourite pages at the top of the sidebar. Rendered only when
 *  there is at least one. No aria-current: the group item stays the single
 *  "current page". SidebarShell finds this block by data-favourites and its
 *  lit row by data-active. */
export default function FavouritesBlock() {
  const { favourites } = useFavourites()
  const { setOpen } = useMobileNav()
  const pathname = usePathname() ?? ''
  const search = useSearchParams()?.toString() ?? ''
  if (favourites.length === 0) return null
  // The phone drawer closes on a pathname change (MobileNavContext); a
  // favourite that only changes the query (Post Inspections tabs) must close
  // it itself. Modified clicks open a new tab and leave the drawer alone.
  const closeDrawer = (e: React.MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    setOpen(false)
  }
  return (
    <div data-favourites="" className="pb-2 mb-1 border-b border-gray-100">
      <p className="px-3 pb-1 text-xs font-semibold text-gray-400 uppercase tracking-wider">Favourites</p>
      {favourites.map((f) => {
        const active = isFavouriteActive(f.href, pathname, search)
        return (
          <MenuLink
            key={f.href}
            href={f.href}
            title={f.label}
            data-active={active ? '' : undefined}
            onClick={closeDrawer}
            className={`flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors ${TAP} ${
              active ? 'bg-blue-50 text-blue-700' : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900'
            }`}
          >
            <span className="w-5 h-5 flex-shrink-0">{navIcon(f.icon)}</span>
            <span className="flex-1 truncate">{f.label}</span>
            <TabPendingIndicator />
          </MenuLink>
        )
      })}
    </div>
  )
}
