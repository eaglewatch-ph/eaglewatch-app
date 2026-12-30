'use client'

// One open case in the to-do list: the guard, the days a reason would be filed for, the site, and what can be done with it. A list line in the
// phone layout, a table row in the laptop one.
import type { MouseEvent, ReactNode } from 'react'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { StatusChip } from '@/components/ui/status-chip'
import { startUncertain } from '@/lib/seven-day/format-copy'
import type { PageLayout } from '@/lib/ui/page-layout'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { CaseRow } from '../case-list/CaseRow'
import { guardLabel } from '../helpers'
import { CaseDays } from './CaseDays'
import type { ToDoCase } from './model'

export type ToDoRowActions = {
  onCopy: (c: ToDoCase) => void
  onHistory: (c: ToDoCase) => void
  /** Opens the form for this case. */
  onGive: (c: ToDoCase) => void
}

// The first text line of each table cell lines up with the text of the row's buttons.
const ROW_ALIGN = '[&>td:not(:last-child)]:pt-4 [&>th]:pt-4'

/** A tap on a row's words ticks it. A tap on a control does not, nor one that ends a text selection, nor one from the row's menu. */
function isRowTap(e: MouseEvent<HTMLElement>): boolean {
  const target = e.target as Element
  // React events bubble through portals: the open menu's items are not inside the row.
  return e.currentTarget.contains(target) && !target.closest('a, button, input, label, [role="checkbox"]') && !window.getSelection()?.toString()
}

export function ToDoRow({ layout, item: c, canFile, busy, tick, tapToTick, button, menuGive, overdueChip, actions, extra, children }: {
  layout: PageLayout
  item: ToDoCase
  canFile: boolean
  busy: boolean
  /** Null = this block has no ticks. */
  tick: { on: boolean; onChange: (on: boolean) => void } | null
  /** A tap anywhere on the row ticks it, and a ticked row turns grey. */
  tapToTick?: boolean
  /** The row's own button ("Change", "Fix the reason"). */
  button?: string
  /** "Give a reason" in the menu, for a row with no button of its own. */
  menuGive?: boolean
  overdueChip?: boolean
  actions: ToDoRowActions
  /** Laptop: the block has a column for the last reason or the manager's note. */
  extra?: boolean
  /** The last reason, or the manager's note. */
  children?: ReactNode
}) {
  const name = guardLabel(c.group)
  const sites = [...new Set(c.days.map((d) => d.detachment_name ?? '—'))].join(', ')
  const writable = canFile && !c.tooMany
  const tickBox = writable && tick ? (
    <label className={`${TAP_ICON_MD} inline-flex shrink-0 items-center justify-center`}>
      <Checkbox checked={tick.on} disabled={busy} onCheckedChange={(v) => tick.onChange(v === true)} aria-label={`Tick ${name}`} />
    </label>
  ) : undefined
  const tappable = !!tapToTick && !!tickBox
  const onClick = tappable && !busy ? (e: MouseEvent<HTMLElement>) => { if (isRowTap(e)) tick!.onChange(!tick!.on) } : undefined
  // Opaque, so the table's pinned cells can take it.
  const tint = !tappable ? 'bg-card' : cn(tick!.on ? 'bg-muted' : 'bg-card hover:bg-[color-mix(in_oklab,var(--color-muted)_50%,var(--color-card))]', !busy && 'cursor-pointer')

  const chips = [
    overdueChip && c.days.some((d) => d.overdue) && <StatusChip key="overdue" tone="danger">Overdue</StatusChip>,
    startUncertain(c.group) && <StatusChip key="start" tone="neutral">Start uncertain</StatusChip>,
    c.group.repeat_this_month >= 3 && <StatusChip key="repeat" tone="danger">3+ streaks this month</StatusChip>,
  ].filter((chip) => chip !== false && chip !== undefined)
  const code = c.group.guard_code
  const tooManyNote = canFile && c.tooMany && <p key="many">Too many days. Contact an admin.</p>
  const main = writable && button ? <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={() => actions.onGive(c)}>{button}</Button> : undefined
  const items: RowMenuItem[] = [
    ...(writable && menuGive ? [{ key: 'give', label: 'Give a reason', disabled: busy, onSelect: () => actions.onGive(c) }] : []),
    { key: 'copy', label: 'Copy', onSelect: () => actions.onCopy(c) },
    { key: 'history', label: 'History', onSelect: () => actions.onHistory(c) },
    { key: 'record', label: "Guard's record", href: `/dashboard/employees/${c.group.guard_id}/deviations` },
  ]
  const menu = <RowMenu who={name} items={items} />

  if (layout === 'laptop') {
    return (
      <CaseRow
        layout="laptop"
        tick={tickBox}
        name={<p className="font-medium">{name}</p>}
        nameCell={(
          <>
            {code && <p className="text-xs text-muted-foreground">{code}</p>}
            {chips.length > 0 && <div className="flex flex-wrap gap-1">{chips}</div>}
          </>
        )}
        cells={[
          { key: 'days', content: <CaseDays days={c.days} /> },
          { key: 'site', content: sites },
          ...(extra ? [{ key: 'extra', content: children }] : []),
        ]}
        main={main}
        menu={menu}
        notes={tooManyNote ? [tooManyNote] : []}
        rowClassName={cn(ROW_ALIGN, tint)}
        onClick={onClick}
      />
    )
  }

  return (
    <li onClick={onClick} className={cn('flex flex-wrap items-start gap-x-3 gap-y-2 border-b py-2 last:border-b-0', tappable && '-mx-2 px-2', tappable && tint)}>
      {tickBox}
      <div className="min-w-0 flex-1 basis-40 space-y-0.5 text-sm break-words">
        <p>
          <span className="font-medium">{name}</span>
          {code && <span className="ml-2 text-xs text-muted-foreground">{code}</span>}
        </p>
        <p className="text-muted-foreground"><CaseDays days={c.days} />, {sites}</p>
        {children}
        <p className="flex flex-wrap gap-2 empty:hidden">{chips}</p>
        {tooManyNote}
      </div>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {main}
        {menu}
      </div>
    </li>
  )
}
