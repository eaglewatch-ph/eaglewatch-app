'use client'

import { MoreHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type MenuEntry = { key: string; label: string; ariaLabel?: string; onSelect: () => void; destructive?: boolean }

/** The ghost "Action ···" menu of a row (EWDS: a row's main action is outline sm, every other action goes here). No entries = no menu at all, never an empty one. */
export default function ActionMenu({ label, items, disabled }: { label: string; items: MenuEntry[]; disabled?: boolean }) {
  if (items.length === 0) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="sm" disabled={disabled} aria-label={`Actions for ${label}`} className={cn(TAP_MD, 'md:min-h-8')}>
          Action <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {items.map((i) => (
          <DropdownMenuItem key={i.key} aria-label={i.ariaLabel} variant={i.destructive ? 'destructive' : 'default'} onSelect={i.onSelect}>{i.label}</DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
