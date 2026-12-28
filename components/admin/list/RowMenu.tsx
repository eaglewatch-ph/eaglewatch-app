// The "Action ···" menu of a list row: links and plain actions. The page owns every dialog and server call; an item only asks.
'use client'

import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { TAP_MD } from '@/lib/ui/tap-target'

/** `newTab` opens an `href` item in a new browser tab (a print page). */
export type RowMenuItem = { key: string; label: string; href?: string; newTab?: boolean; disabled?: boolean; onSelect?: () => void }

export default function RowMenu({ who, items, disabled = false }: { who: string; items: RowMenuItem[]; disabled?: boolean }) {
  if (items.length === 0) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" disabled={disabled} aria-label={`Action ··· for ${who}`} className={TAP_MD}>Action ···</Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        {items.map((i) => i.href && i.newTab ? (
          <DropdownMenuItem key={i.key} asChild>
            {/* tap-ok: the menu item is the tap target and the link fills it */}
            <a href={i.href} target="_blank" rel="noreferrer">{i.label}</a>
          </DropdownMenuItem>
        ) : i.href ? (
          <DropdownMenuItem key={i.key} asChild>
            {/* tap-ok: the menu item is the tap target and the link fills it */}
            <Link href={i.href}>{i.label}</Link>
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem key={i.key} disabled={i.disabled} onSelect={i.onSelect}>{i.label}</DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
