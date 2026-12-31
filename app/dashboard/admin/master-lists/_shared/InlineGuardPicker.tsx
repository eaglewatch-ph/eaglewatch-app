'use client'

import { useRef, useState } from 'react'
import { Input } from '@/components/ui/input'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { isInDisabledFieldset } from '@/lib/ui/fieldset-gate'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { GuardOption } from './guard-options-loader'

/** The type-to-search guard box of the Manpower panels, over the page's already loaded `guardOptions`.
 *  The results are a portal, so no table or panel can cut them off. Arrow keys walk them; Escape closes. */
export default function InlineGuardPicker({ guardOptions, onPick, disabled }: {
  guardOptions: GuardOption[]
  onPick: (g: GuardOption) => void
  disabled: boolean
}) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const query = q.toLowerCase().trim()
  const filtered = query
    ? guardOptions.filter((g) =>
        g.full_name.toLowerCase().includes(query) ||
        g.guard_code?.toLowerCase().includes(query)).slice(0, 8)
    : []
  const shown = open && !disabled && filtered.length > 0
  const options = () => Array.from(listRef.current?.querySelectorAll('button') ?? [])

  function onListKeyDown(e: React.KeyboardEvent) {
    // Tab leaves from the search box, as if the focus had never moved into the portal.
    if (e.key === 'Tab') { setOpen(false); inputRef.current?.focus(); return }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const items = options()
    const next = items.indexOf(document.activeElement as HTMLButtonElement) + (e.key === 'ArrowDown' ? 1 : -1)
    if (next < 0) inputRef.current?.focus()
    else items[Math.min(next, items.length - 1)]?.focus()
  }

  return (
    <Popover open={shown} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <Input
          ref={inputRef}
          value={q}
          disabled={disabled}
          placeholder="Search guards…"
          aria-label="Search guards"
          // The list is a portal, which a view-only <fieldset disabled> does not reach: never open from inside one.
          onChange={(e) => { setQ(e.target.value); setOpen(!isInDisabledFieldset(e.target)) }}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown') return
            e.preventDefault()
            if (shown) options()[0]?.focus()
            else setOpen(true)
          }}
          className={TAP_MD}
        />
      </PopoverAnchor>
      <PopoverContent
        ref={listRef}
        align="start"
        collisionPadding={8}
        aria-label="Matching guards"
        onKeyDown={onListKeyDown}
        // The typing stays in the box; closing never moves the focus on its own.
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onEscapeKeyDown={() => inputRef.current?.focus()}
        onInteractOutside={(e) => { if (e.target === inputRef.current) e.preventDefault() }}
        className="max-h-[min(12rem,var(--radix-popover-content-available-height))] w-64 overflow-y-auto p-0 text-left"
      >
        {filtered.map((g) => (
          <button key={g.id} type="button" disabled={disabled}
            onClick={() => { onPick(g); setQ(''); setOpen(false); inputRef.current?.focus() }}
            className={cn(TAP_MD, 'w-full break-words px-2.5 py-1.5 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:ring-ring/50 disabled:opacity-60')}>
            <span className="font-semibold text-foreground">{g.full_name}</span>
            {g.guard_code && <span className="ml-1 font-mono text-xs text-muted-foreground">#{g.guard_code}</span>}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  )
}
