'use client'

import { Star } from 'lucide-react'
import { usePathname, useSearchParams } from 'next/navigation'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useOptionalFavourites } from '../FavouritesProvider'

/** ☆/★ at the end of the trail: pin the page you're on. Only on pages with
 *  their own palette entry; hidden while viewing as someone else. */
export default function FavouriteStar() {
  const fav = useOptionalFavourites()
  const pathname = usePathname() ?? ''
  const search = useSearchParams()?.toString() ?? ''
  if (!fav || !fav.persist) return null
  const page = fav.pageFor(pathname, search)
  if (!page) return null
  const pinned = fav.isPinned(page.href)
  const label = pinned ? `Remove ${page.label} from favourites` : `Add ${page.label} to favourites`
  return (
    <button
      type="button"
      aria-pressed={pinned}
      aria-label={label}
      title={label}
      onClick={() => fav.toggle(page.href)}
      className={cn(TAP_ICON_MD, 'inline-flex shrink-0 items-center justify-center rounded hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
    >
      <Star className={cn('size-4', pinned ? 'fill-amber-600 text-amber-600' : 'text-gray-400')} aria-hidden="true" />
    </button>
  )
}
