'use client'

// One open case in the to-do list: the guard, the days a reason would be filed for, the site, and what can be done with it.
import Link from 'next/link'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { StatusChip } from '@/components/ui/status-chip'
import { startUncertain } from '@/lib/seven-day/format-copy'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { guardLabel } from '../helpers'
import { CaseDays } from './CaseDays'
import type { ToDoCase } from './model'

export type ToDoRowActions = {
  onCopy: (c: ToDoCase) => void
  onHistory: (c: ToDoCase) => void
  /** Opens the form for this case. */
  onGive: (c: ToDoCase) => void
}

export function ToDoRow({ item: c, canFile, busy, tick, button, menuGive, overdueChip, actions, children }: {
  item: ToDoCase
  canFile: boolean
  busy: boolean
  /** Null = this block has no ticks. */
  tick: { on: boolean; onChange: (on: boolean) => void } | null
  /** The row's own button ("Change", "Fix the reason"). */
  button?: string
  /** "Give a reason" in the menu, for a row with no button of its own. */
  menuGive?: boolean
  overdueChip?: boolean
  actions: ToDoRowActions
  /** The last reason, or the manager's note. */
  children?: ReactNode
}) {
  const name = guardLabel(c.group)
  const sites = [...new Set(c.days.map((d) => d.detachment_name ?? '—'))].join(', ')
  const writable = canFile && !c.tooMany
  return (
    <li className="flex flex-wrap items-start gap-x-3 gap-y-2 border-b py-2 last:border-b-0">
      {writable && tick && (
        <label className={`${TAP_ICON_MD} inline-flex shrink-0 items-center justify-center`}>
          <Checkbox checked={tick.on} disabled={busy} onCheckedChange={(v) => tick.onChange(v === true)} aria-label={`Tick ${name}`} />
        </label>
      )}
      <div className="min-w-0 flex-1 basis-40 space-y-0.5 text-sm break-words">
        <p>
          <span className="font-medium">{name}</span>
          {c.group.guard_code && <span className="ml-2 text-xs text-muted-foreground">{c.group.guard_code}</span>}
        </p>
        <p className="text-muted-foreground"><CaseDays days={c.days} />, {sites}</p>
        {children}
        <p className="flex flex-wrap gap-2 empty:hidden">
          {overdueChip && c.days.some((d) => d.overdue) && <StatusChip tone="danger">Overdue</StatusChip>}
          {startUncertain(c.group) && <StatusChip tone="neutral">Start uncertain</StatusChip>}
          {c.group.repeat_this_month >= 3 && <StatusChip tone="danger">3+ streaks this month</StatusChip>}
        </p>
        {canFile && c.tooMany && <p>Too many days. Contact an admin.</p>}
      </div>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {writable && button && <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => actions.onGive(c)}>{button}</Button>}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" className={TAP_MD}>Action ···</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {writable && menuGive && <DropdownMenuItem disabled={busy} onSelect={() => actions.onGive(c)}>Give a reason</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => actions.onCopy(c)}>Copy</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => actions.onHistory(c)}>History</DropdownMenuItem>
            <DropdownMenuItem asChild><Link href={`/dashboard/employees/${c.group.guard_id}/deviations`}>Guard&apos;s record</Link></DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </li>
  )
}
