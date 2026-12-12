'use client'

// The All-records guard-status multi-select (`?estatus=`). Ticks are a local draft: the page reloads once, on Apply, not per tick.
// Nothing ticked = the default population (permanent-out guards left out), the same thing the URL means with no `estatus`.

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { RECORD_STATUS_OPTIONS } from './filter-params'

export default function GuardStatusFilter({ selected, onApply }: {
  /** The statuses in force (null = default population). */
  selected: string[] | null
  /** Called with the comma list to write, or null for the default population. */
  onApply: (estatus: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<Set<string>>(new Set(selected ?? []))
  const allCount = RECORD_STATUS_OPTIONS.length
  const summary = !selected ? 'Default' : selected.length === allCount ? 'All statuses' : `${selected.length} selected`

  const toggle = (v: string) => setDraft((d) => { const n = new Set(d); if (n.has(v)) n.delete(v); else n.add(v); return n })
  const apply = () => {
    setOpen(false)
    const picked = RECORD_STATUS_OPTIONS.filter((o) => draft.has(o.value)).map((o) => o.value)
    const same = picked.length === (selected?.length ?? 0) && picked.every((v) => selected?.includes(v))
    if (!same) onApply(picked.length ? picked.join(',') : null)
  }

  return (
    <Popover open={open} onOpenChange={(o) => { if (o) setDraft(new Set(selected ?? [])); setOpen(o) }}>
      <PopoverTrigger asChild>
        <Button variant="outline" className={cn(TAP_MD, 'w-full justify-between font-normal')} aria-label="Guard status">
          <span className="truncate">{summary}</span>
          <span aria-hidden="true" className="text-muted-foreground">▾</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[300px] p-0" align="start">
        <p className="border-b px-3 py-2 text-xs text-muted-foreground">
          Nothing ticked = the default list, which leaves out resigned, dismissed, back-out, AWOL permanent and deceased guards.
        </p>
        <ul className="max-h-72 overflow-y-auto py-1">
          {RECORD_STATUS_OPTIONS.map((o) => (
            <li key={o.value}>
              <label className={cn(TAP_MD, 'flex cursor-pointer items-center gap-2 px-3 text-sm text-foreground hover:bg-accent')}>
                {/* tap-ok: native checkbox; the wrapping <label> carries the 44px target */}
                <input type="checkbox" checked={draft.has(o.value)} onChange={() => toggle(o.value)} className="h-4 w-4 rounded border-input accent-primary" />
                {o.label}
              </label>
            </li>
          ))}
        </ul>
        <div className="flex items-center justify-between gap-2 border-t px-3 py-2">
          <Button type="button" variant="ghost" size="xs" className={TAP_MD} onClick={() => setDraft(new Set())}>Clear</Button>
          <Button type="button" size="xs" className={TAP_MD} onClick={apply}>Apply</Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
