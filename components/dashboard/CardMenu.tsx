// components/dashboard/CardMenu.tsx
// ⋯ popover for card-level actions. Wraps shadcn DropdownMenu primitives for
// focus trap + Esc-close + click-outside behavior.
// `label` is the visible title of the card/list the menu belongs to; the trigger
// is named `${label} actions` so a screen reader can tell the many ⋯ buttons
// on one page apart.
'use client'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'

export type CardMenuItem = {
  label: string
  icon?: string
  onClick: () => void | Promise<void>
}

// `triggerLabel` swaps the ⋯ for an outlined text button (a page-heading slot, where a bare ⋯ is a blank full-width row on phones).
// The visible text is then the accessible name, so pass a word that says what the menu does ("Export").
export function CardMenu({ items, label, triggerLabel }: { items: CardMenuItem[]; label: string; triggerLabel?: string }) {
  if (items.length === 0) return null
  return (
    <DropdownMenu>
      {/* No `asChild` here — alone among the 22 DropdownMenuTrigger call
          sites — so Radix renders its OWN <button> and this className is the
          only thing sizing it. `px-1.5 py-0.5 leading-none` came to ~20px.
          `inline-flex items-center justify-center` is required alongside
          TAP_ICON_MD: a min-height on a default-`inline-block` button grows
          the box without moving the glyph off the top edge. */}
      {triggerLabel ? (
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" className={cn(TAP_MD)}>{triggerLabel}</Button>
        </DropdownMenuTrigger>
      ) : (
        <DropdownMenuTrigger
          aria-label={`${label} actions`}
          className={`inline-flex items-center justify-center text-gray-400 hover:text-gray-700 text-base leading-none px-1.5 py-0.5 rounded hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ICON_MD}`}
        >
          ⋯
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent align="end" className="min-w-[160px]">
        {items.map((it) => (
          <DropdownMenuItem
            key={it.label}
            onClick={(e) => {
              e.preventDefault()
              void it.onClick()
            }}
            className="text-xs cursor-pointer"
          >
            {it.icon && <span className="mr-2" aria-hidden>{it.icon}</span>}
            {it.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
