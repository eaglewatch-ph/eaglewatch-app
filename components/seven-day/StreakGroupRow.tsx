'use client'

// One streak (a guard + streak start) in ONE status: its days of that status, and the buttons the matrix allows. An approver selects the
// for-approval days and decides, or reopens approved / rejected ones; days the viewer justified themselves cannot be selected for a decision (the
// database refuses with P0403 anyway). Open days (shown from a link) offer the reason form, only at sites the viewer may file for. Used by the
// Filed tab and the linked case.
import { useId, useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { copySevenDay } from '@/lib/seven-day/copy'
import { reasonWords } from '@/lib/seven-day/presets'
import type { SevenDayRights } from '@/lib/seven-day/rights'
import type { SevenDayDay, SevenDayGroup, SevenDayStatus } from '@/lib/seven-day/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { MAX_DAYS_PER_WRITE, SECTION_TITLES, STATUS_TONE, guardLabel, isOwnDecision, isOwnSubmission } from './helpers'
import type { DecideOutcome } from './DecideDialog'
import { CaseDays } from './duty/CaseDays'
import { startUncertain } from '@/lib/seven-day/format-copy'

export type RowActions = {
  /** `unticked` = the ids of `days` the form starts without. */
  onJustify: (group: SevenDayGroup, days: SevenDayDay[], unticked: string[]) => void
  onDecide: (group: SevenDayGroup, days: SevenDayDay[], outcome: DecideOutcome) => void
  onHistory: (group: SevenDayGroup) => void
}

function distinctByDay(days: SevenDayDay[], pick: (d: SevenDayDay) => { id: string; text: string } | null | undefined) {
  const out = new Map<string, { id: string; text: string; numbers: number[] }>()
  for (const d of days) {
    const p = pick(d)
    if (!p) continue
    const hit = out.get(p.id)
    if (hit) hit.numbers.push(d.day_number)
    else out.set(p.id, { ...p, numbers: [d.day_number] })
  }
  return [...out.values()].map((o) => ({ id: o.id, text: o.text, dayLabel: `${o.numbers.length === 1 ? 'day' : 'days'} ${o.numbers.join(', ')}` }))
}

export function StreakGroupRow({ group, status, rights, viewerId, highlighted, siteFilter, saSites, fileSites, busy, actions, clientLabel, waitingSince }: {
  group: SevenDayGroup; status: SevenDayStatus; rights: SevenDayRights; viewerId: string; highlighted: boolean
  /** The detachment filter in force ('' = none): the filter picks streaks, but a streak can span sites, so only days at that site are pre-ticked. */
  siteFilter: string
  /** The sites of the SA filter in force (null = no SA filter; empty = they could not be read): the SA filter also picks whole streaks, so only days at these sites are pre-ticked. */
  saSites: string[] | null
  /** Where the viewer may file (null = no limit). */
  fileSites: string[] | null
  /** A send of reasons is under way. */
  busy: boolean
  actions: RowActions
  /** The approvals list mixes both clients: each row names its own. */
  clientLabel?: string
  /** When the longest-waiting reason was filed (the approvals list, oldest first). */
  waitingSince?: string
}) {
  const days = group.days.filter((d) => d.status === status)
  const decisionSection = status === 'for_approval' || status === 'approved' || status === 'rejected'
  // A day the viewer cannot decide (their own justification, or for a reopen their own decision) is shown but not selectable. A waiting day with no
  // justification was painted from the viewer's own filing and is not re-read yet, so it is theirs too.
  const blocked = (d: SevenDayDay) => decisionSection && rights.canDecide
    && (isOwnSubmission(d, viewerId) || (status === 'for_approval' ? !d.current_submission : isOwnDecision(d, viewerId)))
  const inFilter = (d: SevenDayDay) => (!siteFilter || d.detachment_id === siteFilter) && (!saSites || saSites.includes(d.detachment_id))
  const [selected, setSelected] = useState<Set<string>>(() => new Set(days.filter((d) => !blocked(d) && inFilter(d)).map((d) => d.id)))
  // Day ticks are for deciding, so they show only to someone who can decide.
  const ticks = decisionSection && rights.canDecide
  const picked = ticks ? days.filter((d) => selected.has(d.id) && !blocked(d)) : []
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const tooMany = days.length > MAX_DAYS_PER_WRITE
  // Phones: a case of several days is one line until "Show days"; from md up the day list is always shown.
  const [daysOpen, setDaysOpen] = useState(false)
  const daysId = useId()
  const foldable = days.length > 1
  // A chip for the folded line, with the count unless every day has it.
  const dayFlag = (label: string, count: number) => count > 0 && <StatusChip tone="danger">{count === days.length ? label : `${label} ${count}`}</StatusChip>
  const siteNames = [...new Set(days.map((d) => d.detachment_name ?? '—'))]
  const sites = siteNames.join(', ')
  const multiSite = new Set(group.days.map((d) => d.detachment_id)).size > 1 || siteNames.length > 1
  const fileable = days.filter((d) => !fileSites || fileSites.includes(d.detachment_id))
  const canJustify = rights.canSubmit && (status === 'pending_sa' || status === 'returned') && fileable.length > 0
  // Decide / reopen buttons are hidden when every day here is the viewer's own justification (or, for a reopen, their own decision).
  const anyDecidable = days.some((d) => !blocked(d))
  const canDecideNow = rights.canDecide && status === 'for_approval' && anyDecidable
  const canReopen = rights.canDecide && (status === 'approved' || status === 'rejected') && anyDecidable

  // Each distinct justification (and return / rejection note) of the days here, labelled by its days: an extension day is justified on its own,
  // so one row can hold several reasons and an approver must see every one they decide on.
  const reasons = distinctByDay(days, (d) => d.current_submission && { id: d.current_submission.id, text: reasonWords(d.current_submission.reason_preset, d.current_submission.reason_text) })
  const notes = status === 'returned' || status === 'rejected'
    ? distinctByDay(days, (d) => d.current_decision?.note ? { id: d.current_decision.id, text: d.current_decision.note } : null)
    : []

  async function copy() {
    try {
      await copySevenDay(group, (picked.length ? picked : days).map((d) => d.id))
      toast.success('Copied')
    } catch {
      toast.error("Couldn't copy. Select the text and copy it by hand.")
    }
  }

  return (
    <li id={`seven-day-${group.guard_id}-${group.streak_start}-${status}${clientLabel ? `-${group.client_kind}` : ''}`} data-highlighted={highlighted || undefined}
      className={cn('rounded-lg border bg-card p-3 space-y-2', highlighted && 'ring-2 ring-ring')}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Link href={`/dashboard/employees/${group.guard_id}/deviations`} className={cn(TAP_MD, 'inline-flex items-center font-medium break-words hover:underline')}>{guardLabel(group)}</Link>
        {group.guard_code && <span className="text-xs text-muted-foreground">{group.guard_code}</span>}
        <StatusChip tone={STATUS_TONE[status]}>{SECTION_TITLES[status]}</StatusChip>
        {clientLabel && <StatusChip tone="neutral">{clientLabel}</StatusChip>}
        <span className="text-sm text-muted-foreground break-words">{sites}</span>
        <span className="text-sm text-muted-foreground">Straight duty from <PhtDate ymd={group.streak_start} /></span>
        {startUncertain(group) && <StatusChip tone="neutral">Start uncertain</StatusChip>}
        {group.repeat_this_month >= 3 && <StatusChip tone="danger">3+ streaks this month</StatusChip>}
        {waitingSince && <span className="text-sm text-muted-foreground">Waiting since <PhtDate instant={waitingSince} /></span>}
      </div>
      {foldable && (
        <div className="flex flex-wrap items-center gap-2 text-sm md:hidden">
          <span><CaseDays days={days} />, {days.length} days</span>
          {ticks && picked.length < days.length && <span className="text-muted-foreground">{picked.length} of {days.length} days ticked</span>}
          {dayFlag('Overdue', days.filter((d) => d.overdue).length)}
          {dayFlag('For discipline', days.filter((d) => d.rejected).length)}
          <Button type="button" variant="outline" className={TAP_MD} aria-expanded={daysOpen} aria-controls={daysId} onClick={() => setDaysOpen((v) => !v)}>
            {daysOpen ? 'Hide days' : 'Show days'}
          </Button>
        </div>
      )}
      <ul id={daysId} className={cn('flex flex-wrap gap-2', foldable && !daysOpen && 'hidden md:flex')} aria-label="Days">
        {days.map((d) => (
          <li key={d.id} className="flex items-center gap-2 rounded-md border px-2 py-1 text-sm">
            {ticks && <Checkbox checked={selected.has(d.id) && !blocked(d)} disabled={blocked(d)} onCheckedChange={() => toggle(d.id)} aria-label={`Select ${d.work_date}`} />}
            <PhtDate ymd={d.work_date} /> <span className="text-xs text-muted-foreground">day {d.day_number}</span>
            {multiSite && <span className="text-xs text-muted-foreground">{d.detachment_name ?? '—'}</span>}
            {d.overdue && <StatusChip tone="danger">Overdue</StatusChip>}
            {d.rejected && <StatusChip tone="danger">For discipline</StatusChip>}
          </li>
        ))}
      </ul>
      {notes.map((n) => (
        <p key={n.id} className="text-sm break-words">{status === 'returned' ? 'Returned' : 'Rejected'}{notes.length > 1 ? ` (${n.dayLabel})` : ''}: {n.text}</p>
      ))}
      {reasons.map((r) => (
        <p key={r.id} className="text-sm text-muted-foreground break-words">Reason{reasons.length > 1 ? ` (${r.dayLabel})` : ''}: {r.text}</p>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        {tooMany && (canJustify || canDecideNow || canReopen) ? (
          <p className="text-sm text-muted-foreground">Too many days. Contact an admin.</p>
        ) : (
          <>
            {canJustify && <Button type="button" className={TAP_MD} disabled={busy} onClick={() => actions.onJustify(group, fileable, fileable.filter((d) => !inFilter(d)).map((d) => d.id))}>{status === 'returned' ? 'Fix the reason' : 'Give a reason'}</Button>}
            {canDecideNow && (
              <>
                <Button type="button" variant="success" className={TAP_MD} disabled={picked.length === 0} onClick={() => actions.onDecide(group, picked, 'approved')}>Approve</Button>
                <Button type="button" variant="outline" className={TAP_MD} disabled={picked.length === 0} onClick={() => actions.onDecide(group, picked, 'returned')}>Return</Button>
                <Button type="button" variant="destructive" className={TAP_MD} disabled={picked.length === 0} onClick={() => actions.onDecide(group, picked, 'rejected')}>Reject</Button>
              </>
            )}
            {canReopen && <Button type="button" variant="outline" className={TAP_MD} disabled={picked.length === 0} onClick={() => actions.onDecide(group, picked, 'reopen')}>Reopen</Button>}
          </>
        )}
        <Button type="button" variant="outline" className={TAP_MD} onClick={copy}>Copy</Button>
        <Button type="button" variant="ghost" className={TAP_MD} onClick={() => actions.onHistory(group)}>History</Button>
      </div>
    </li>
  )
}
