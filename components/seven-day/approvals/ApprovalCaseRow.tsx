'use client'

// One case waiting for a decision: a table row from `md`, a ListCard below it. Its tick and its buttons use exactly the row's days, without the
// viewer's own submissions. "Choose days" narrows the buttons to the days ticked there, and takes the whole case out of the bulk tick.
import Link from 'next/link'
import { toast } from 'sonner'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { ListCard } from '@/components/ui/list-card'
import { StatusChip } from '@/components/ui/status-chip'
import { copySevenDay } from '@/lib/seven-day/copy'
import type { SevenDayDay } from '@/lib/seven-day/types'
import { TAP_ALWAYS, TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import type { DecideOutcome } from '../DecideDialog'
import { CLIENT_LABELS, guardLabel, MAX_DAYS_PER_WRITE } from '../helpers'
import { decidableDays, filedBy, reasonLines, siteNames, tickedDays, waitedText, type Ticks, type WaitingRow } from './model'
import { WaitedSince } from './WaitedSince'
import { startUncertain } from '@/lib/seven-day/format-copy'

export type ApprovalCaseRowProps = {
  layout: 'row' | 'card'
  row: WaitingRow
  /** The case's other SAs, as text ('' = none). */
  alsoUnder: string
  viewerId: string
  canDecide: boolean
  today: string
  ticks: Ticks
  onTick: (days: readonly SevenDayDay[], on: boolean) => void
  /** Null = "Choose days" is closed. */
  chosen: Ticks | null
  onChoose: (next: Ticks | null) => void
  /** Why the last bulk approve did not approve this case. */
  refusal: string | undefined
  onDecide: (days: SevenDayDay[], outcome: Exclude<DecideOutcome, 'reopen'>) => void
  onHistory: () => void
}

const START_UNCERTAIN = 'Start uncertain: the duty records may not reach back to the first day of this straight duty.'

export function ApprovalCaseRow({ layout, row, alsoUnder, viewerId, canDecide, today, ticks, onTick, chosen, onChoose, refusal, onDecide, onHistory }: ApprovalCaseRowProps) {
  const { group, days } = row
  const name = guardLabel(group)
  const client = CLIENT_LABELS[group.client_kind]
  const tooMany = days.length > MAX_DAYS_PER_WRITE
  const decidable = decidableDays(days, viewerId)
  const own = days.length - decidable.length
  const acted = chosen ? tickedDays(decidable, chosen) : decidable
  const mayDecide = canDecide && !tooMany && decidable.length > 0

  const tickedCount = tickedDays(decidable, ticks).length
  const tickState = tickedCount === 0 ? false : tickedCount === decidable.length ? true : 'indeterminate'
  const tick = canDecide && !tooMany && !chosen && (
    <label className={`${TAP_ICON_MD} inline-flex shrink-0 items-center justify-center`}>
      <Checkbox aria-label={`Select ${name}, ${client}`} checked={tickState} disabled={!decidable.length} onCheckedChange={() => onTick(decidable, tickState !== true)} />
    </label>
  )

  async function copy() {
    try {
      await copySevenDay(group, (acted.length ? acted : days).map((d) => d.id))
      toast.success('Copied')
    } catch {
      toast.error("Couldn't copy. Select the text and copy it by hand.")
    }
  }
  function toggleChoose() {
    if (chosen) return onChoose(null)
    // The whole case, not only this row's days: under an SA filter the other SA's ticks are out of sight.
    onTick(group.days, false)
    onChoose(new Map(decidable.map((d) => [d.id, d.version])))
  }
  function toggleDay(d: SevenDayDay, on: boolean) {
    const next = new Map(chosen)
    if (on) next.set(d.id, d.version)
    else next.delete(d.id)
    onChoose(next)
  }

  const menuItems: RowMenuItem[] = [
    ...(mayDecide && layout === 'card' ? [{ key: 'reject', label: 'Reject', disabled: !acted.length, onSelect: () => onDecide(acted, 'rejected') }] : []),
    ...(mayDecide ? [{ key: 'return', label: 'Return', disabled: !acted.length, onSelect: () => onDecide(acted, 'returned') }] : []),
    { key: 'copy', label: 'Copy', onSelect: () => void copy() },
    { key: 'history', label: 'History', onSelect: onHistory },
    ...(mayDecide && (days.length > 1 || chosen) ? [{ key: 'choose', label: chosen ? 'Close day choice' : 'Choose days', onSelect: toggleChoose }] : []),
  ]
  const menu = <RowMenu who={name} items={menuItems} />
  const approve = mayDecide && (
    <Button type="button" variant="success" className={layout === 'card' ? TAP_ALWAYS : TAP_MD} disabled={!acted.length} onClick={() => onDecide(acted, 'approved')}>Approve</Button>
  )

  const nameLink = <Link href={`/dashboard/employees/${group.guard_id}/deviations`} className={`${TAP_MD} inline-flex items-center break-words font-medium hover:underline`}>{name}</Link>
  const chips = [
    group.repeat_this_month >= 3 && <StatusChip key="repeat" tone="danger">3+ streaks this month</StatusChip>,
    startUncertain(group) && <StatusChip key="start" tone="neutral">Start uncertain</StatusChip>,
  ].filter((c) => c !== false)
  const multiSite = new Set(days.map((d) => d.detachment_id)).size > 1
  const dates = (
    <ul className="flex flex-wrap gap-x-3" aria-label="Days">
      {days.map((d) => (
        <li key={d.id}>
          <PhtDate ymd={d.work_date} /> <span className="text-xs text-muted-foreground">day {d.day_number}{multiSite ? `, ${d.detachment_name ?? '—'}` : ''}</span>
        </li>
      ))}
    </ul>
  )
  const reasons = reasonLines(days)
  const reasonList = reasons.map((r) => (
    <p key={r.id} className="break-words">Reason{reasons.length > 1 ? ` (${r.dayLabel})` : ''}: {r.text}</p>
  ))
  const waited = row.waitingSince ? <WaitedSince since={row.waitingSince} text={waitedText(row.waitingSince, today)} prefix="Waiting " /> : null
  const also = alsoUnder && <p className="text-xs text-muted-foreground">also under {alsoUnder}</p>

  const notes = [
    refusal && <p key="refusal" className="text-sm text-danger-fg">{refusal}</p>,
    canDecide && own > 0 && (
      <p key="own" className="text-sm text-muted-foreground">
        {decidable.length ? `The reason for ${own} of these days is your own, so those are left out.` : 'You filed this reason: another approver must decide it.'}
      </p>
    ),
    canDecide && tooMany && <p key="many" className="text-sm text-muted-foreground">Too many days — contact an admin</p>,
    tickState === 'indeterminate' && !chosen && <p key="partly" className="text-sm text-muted-foreground">{tickedCount} of {decidable.length} days ticked</p>,
    chosen && (
      <fieldset key="choose" className="space-y-2">
        <legend className="text-sm font-medium">Choose days for {name}</legend>
        <div className="flex flex-wrap gap-2">
          {days.map((d) => (
            <label key={d.id} className={`${TAP_MD} flex items-center gap-2 rounded-md border px-2 py-1 text-sm`}>
              <Checkbox checked={chosen.get(d.id) === d.version && decidable.includes(d)} disabled={!decidable.includes(d)} onCheckedChange={(v) => toggleDay(d, v === true)} aria-label={`Choose ${d.work_date}`} />
              <PhtDate ymd={d.work_date} /> <span className="text-xs text-muted-foreground">day {d.day_number}</span>
            </label>
          ))}
        </div>
        <Button type="button" variant="outline" className={TAP_MD} onClick={toggleChoose}>Close day choice</Button>
      </fieldset>
    ),
  ].filter(Boolean)

  if (layout === 'card') {
    return (
      <li data-case={row.caseKey} className="space-y-1">
        <ListCard
          name={<span className="flex items-center gap-1">{tick}{nameLink}</span>}
          code={[group.guard_code, client].filter(Boolean).join(' · ')}
          chips={chips.length === 2 ? [chips[0], chips[1]] : chips.length === 1 ? [chips[0]] : []}
          fact={<div className="space-y-1">{dates}<p>{siteNames(days)}</p>{reasonList}{also}</div>}
          mainAction={approve || undefined}
          menu={menu}
          details={[
            { id: 'filed', label: 'Filed by', value: filedBy(days) },
            { id: 'waiting', label: 'Waiting', value: waited },
            ...(startUncertain(group) ? [{ id: 'start', label: 'Start', value: START_UNCERTAIN }] : []),
          ]}
        />
        {notes}
      </li>
    )
  }

  const columns = canDecide ? 5 : 4
  return (
    <tbody data-case={row.caseKey} className="border-b last:border-0">
      <tr className="align-top">
        {canDecide && <td className="p-2">{tick}</td>}
        <th scope="row" className="space-y-1 break-words p-2 text-left font-normal">
          <div className="flex flex-wrap items-center gap-x-2">{nameLink}{group.guard_code && <span className="text-xs text-muted-foreground">{group.guard_code}</span>}</div>
          <p className="text-xs text-muted-foreground">{client}</p>
          {chips.length > 0 && <div className="flex flex-wrap gap-1">{chips}</div>}
          {startUncertain(group) && <p className="text-xs text-muted-foreground">{START_UNCERTAIN}</p>}
          {also}
        </th>
        <td className="space-y-1 break-words p-2"><p>{siteNames(days)}</p>{dates}</td>
        <td className="space-y-1 break-words p-2">
          {reasonList}
          <p className="text-xs text-muted-foreground">Filed by {filedBy(days)}</p>
          <p className="text-xs text-muted-foreground">{waited}</p>
        </td>
        <td className="p-2">
          <div className="flex flex-wrap justify-end gap-2">
            {approve}
            {mayDecide && <Button type="button" variant="destructive" className={TAP_MD} disabled={!acted.length} onClick={() => onDecide(acted, 'rejected')}>Reject</Button>}
            {menu}
          </div>
        </td>
      </tr>
      {notes.length > 0 && <tr><td colSpan={columns} className="space-y-2 px-2 pb-2">{notes}</td></tr>}
    </tbody>
  )
}
