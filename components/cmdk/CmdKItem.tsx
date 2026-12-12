// components/cmdk/CmdKItem.tsx
'use client'

import type { MouseEvent, PointerEvent } from 'react'
import { StarIcon } from 'lucide-react'
import { CommandItem } from '@/components/ui/command'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { PaletteItem } from '@/lib/cmdk/types'

/** The one sr-only node every pinned row's aria-describedby points at
 *  (rendered once by CmdKResults when a Pinned group is on screen). */
export const PIN_HINT_ID = 'cmdk-pin-unpin-hint'
export const PIN_HINT_TEXT = 'Press Command or Control plus Backspace to unpin.'

/** The one sr-only node every favouritable page row's aria-describedby points at. */
export const FAV_HINT_ID = 'cmdk-fav-hint'
export const FAV_HINT_TEXT = 'Press Command or Control plus D to add or remove this page from favourites.'

/** The canonical page href behind the highlighted row, or null for any other row. */
export function highlightedPageHref(root: Element | null): string | null {
  return root?.querySelector('[cmdk-item][data-selected="true"]')?.getAttribute('data-page-href') ?? null
}

/** The highlighted page row's label (rows carry data-page-label beside data-page-href), so a
 *  control outside the listbox can name the page it acts on. */
export function highlightedPageLabel(root: Element | null): string | null {
  return root?.querySelector('[cmdk-item][data-selected="true"]')?.getAttribute('data-page-label') ?? null
}

export function CmdKItem({
  item, onSelect, value, pinId, onUnpin, pageHref, favourite, onToggleFavourite,
}: {
  item: PaletteItem
  onSelect: (item: PaletteItem) => void
  /** Overrides the cmdk value (selection identity). Needed when the same
   *  entity renders twice in one list (a pinned site that is also in Recent):
   *  equal values would highlight both rows and resolve Enter to the wrong one. */
  value?: string
  /** Marks a pinned-site row (`data-pin-id`) so unpin affordances can find it. */
  pinId?: string
  /** Pinned rows: unpin this site. Adds a presentational mouse/touch icon; the
   *  keyboard routes (⌘⌫ and the footer button) live outside the option. */
  onUnpin?: () => void
  /** Page rows: the canonical page href (`data-page-href`), so ⌘D and the footer
   *  can find the highlighted page. */
  pageHref?: string
  /** Page rows: this page is a favourite (filled star). */
  favourite?: boolean
  /** Page rows: toggle this page as a favourite. Adds a presentational star
   *  (same non-control rules as the unpin icon); keyboard users have ⌘D and the footer button. */
  onToggleFavourite?: () => void
}) {
  const pinned = pinId !== undefined
  // The icon is NOT a control: a focusable/interactive child inside role="option"
  // is invalid ARIA, and cmdk's root Enter handler dispatches to the selected
  // item whatever has focus, so a nested button would open AND unpin. It stops
  // the row's own click (which would navigate) and calls the same unpin as the
  // keyboard routes; screen-reader users have ⌘⌫ and the footer button.
  const stop = (e: PointerEvent | MouseEvent) => { e.stopPropagation(); e.preventDefault() }
  return (
    <CommandItem
      value={value ?? `${item.kind}-${item.id}-${item.label}`}
      onSelect={() => onSelect(item)}
      data-pin-id={pinId}
      data-page-href={pageHref}
      data-page-label={pageHref ? item.label : undefined}
      aria-keyshortcuts={pinned ? 'Meta+Backspace Control+Backspace' : onToggleFavourite ? 'Meta+D Control+D' : undefined}
      aria-describedby={pinned ? PIN_HINT_ID : onToggleFavourite ? FAV_HINT_ID : undefined}
      className={pinned || onToggleFavourite ? 'group/pin' : undefined}
    >
      <div className="flex items-center gap-3 w-full">
        {/* The name wins over the meta: with a meta beside it the label takes its content width
            (never shrinks), capped at 65% so a long meta still gets room; the meta (min-w-0)
            truncates first. Both show in full when they fit. With no meta the label may shrink
            so a long name truncates before the row icons. */}
        <span className={cn('min-w-0 grow truncate', item.meta && 'max-w-[65%] shrink-0')}>{item.label}</span>
        {item.meta && <span className="ml-auto min-w-0 text-xs text-gray-500 truncate">{item.meta}</span>}
        {pinned && onUnpin && (
          <span
            role="presentation"
            aria-hidden="true"
            title="Unpin from My Sites"
            data-pin-unpin-icon=""
            className={cn(
              TAP_ICON_MD,
              // -my-3 cancels the row's py-3 so the 44px phone hit area spans the row.
              '-my-3 inline-flex shrink-0 items-center justify-center rounded md:my-0',
              'text-gray-400 opacity-0 hover:text-gray-700',
              'group-hover/pin:opacity-100 group-data-[selected=true]/pin:opacity-100 [@media(pointer:coarse)]:opacity-100',
            )}
            onPointerDown={stop}
            onMouseDown={stop} // keeps focus in the search input
            onClick={(e) => { stop(e); onUnpin() }}
          >
            <StarIcon className="size-4" />
          </span>
        )}
        {!pinned && onToggleFavourite && (
          <span
            role="presentation"
            aria-hidden="true"
            title={favourite ? 'Remove from favourites' : 'Add to favourites'}
            data-fav-icon=""
            className={cn(
              TAP_ICON_MD,
              '-my-3 inline-flex shrink-0 items-center justify-center rounded md:my-0 hover:text-gray-700',
              favourite ? 'text-amber-600' : 'text-gray-400',
              'opacity-0 group-hover/pin:opacity-100 group-data-[selected=true]/pin:opacity-100 [@media(pointer:coarse)]:opacity-100',
            )}
            onPointerDown={stop}
            onMouseDown={stop}
            onClick={(e) => { stop(e); onToggleFavourite() }}
          >
            <StarIcon className={cn('size-4', favourite && 'fill-amber-600')} />
          </span>
        )}
      </div>
    </CommandItem>
  )
}
