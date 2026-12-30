'use client'

// One streak (a guard + streak start) in ONE status: its days of that status, and the buttons the matrix allows. An approver selects the
// for-approval days and decides, or reopens approved / rejected ones; days the viewer justified themselves cannot be selected for a decision (the
// database refuses with P0403 anyway). Open days (shown from a link) offer the reason form, and waiting ones offer to change the reason, both
// only at sites the viewer may file for. Used by the Filed tab and the linked case; CaseRow draws it, this file holds the rules. The ticks and
// the day list's open state belong to the queue, so they outlive a change of layout.
import { useId } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { StatusChip } from '@/components/ui/status-chip'
import { PhtDate } from '@/components/datetime/PhtDate'
import { copySevenDay } from '@/lib/seven-day/copy'
import { reasonWords } from '@/lib/seven-day/presets'
import type { SevenDayRights } from '@/lib/seven-day/rights'
import type { SevenDayDay, SevenDayGroup, SevenDayStatus } from '@/lib/seven-day/types'
import type { PageLayout } from '@/lib/ui/page-layout'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { MAX_DAYS_PER_WRITE, SECTION_TITLES, STATUS_TONE, guardLabel, isOwnDecision, isOwnSubmission } from './helpers'
import { CaseRow } from './case-list/CaseRow'
import type { DecideOutcome } from './DecideDialog'
import { SiteDays } from './duty/CaseDays'
import { newestReason, sameReason } from './duty/model'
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

type RowRules = {
  group: SevenDayGroup; status: SevenDayStatus; rights: SevenDayRights; viewerId: string
  /** The detachment filter in force ('' = none): the filter picks streaks, but a streak can span sites, so only days at that site are pre-ticked. */
  siteFilter: string
  /** The sites of the SA filter in force (null = no SA filter; empty = they could not be read): the SA filter also picks whole streaks, so only days at these sites are pre-ticked. */
  saSites: string[] | null
}

/** The row's days, and which of them this viewer may act on. */
function rowDays({ group, status, rights, viewerId, siteFilter, saSites }: RowRules) {
  const days = group.days.filter((d) => d.status === status)
  const decisionSection = status === 'for_approval' || status === 'approved' || status === 'rejected'
  // A day the viewer cannot decide (their own justification, or for a reopen their own decision) is shown but not selectable. A waiting day with no
  // justification was painted from the viewer's own filing and is not re-read yet, so it is theirs too.
  const blocked = (d: SevenDayDay) => decisionSection && rights.canDecide
    && (isOwnSubmission(d, viewerId) || (status === 'for_approval' ? !d.current_submission : isOwnDecision(d, viewerId)))
  const inFilter = (d: SevenDayDay) => (!siteFilter || d.detachment_id === siteFilter) && (!saSites || saSites.includes(d.detachment_id))
  const eligible = days.filter((d) => !blocked(d))
  // Day ticks are for deciding, so they show only to someone who can decide.
  return { days, blocked, inFilter, eligible, defaultTicks: eligible.filter(inFilter).map((d) => d.id), ticks: decisionSection && rights.canDecide }
}

export type FiledRowState = { ticked: ReadonlySet<string>; open: boolean }

/** How a row starts: the eligible days inside both filters ticked, and its day list open when a filter left some out. */
export function filedRowStart(rules: RowRules): FiledRowState {
  const { eligible, defaultTicks, ticks } = rowDays(rules)
  return { ticked: new Set(defaultTicks), open: ticks && defaultTicks.length < eligible.length }
}

export function StreakGroupRow({ layout, group, status, rights, viewerId, highlighted, siteFilter, saSites, fileSites, busy, actions, state, onState }: RowRules & {
  layout: PageLayout
  highlighted: boolean
  /** Where the viewer may file (null = no limit). */
  fileSites: string[] | null
  /** A send of reasons is under way. */
  busy: boolean
  actions: RowActions
  state: FiledRowState
  onState: (next: FiledRowState) => void
}) {
  const { days, blocked, inFilter, eligible, defaultTicks, ticks } = rowDays({ group, status, rights, viewerId, siteFilter, saSites })
  const picked = ticks ? eligible.filter((d) => state.ticked.has(d.id)) : []
  const toggle = (id: string) => {
    const next = new Set(state.ticked)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    onState({ ...state, ticked: next })
  }
  const setOpen = (open: boolean) => onState({ ...state, open })
  const daysId = useId()
  const tooMany = days.length > MAX_DAYS_PER_WRITE
  // More than one day, or a lone day that does not start ticked (so a tick by hand can be undone after closing).
  const listable = days.length > 1 || (ticks && !defaultTicks.includes(days[0]?.id ?? ''))
  const open = listable && state.open
  const listLabel = open ? (ticks ? 'Close day choice' : 'Hide days') : ticks ? 'Choose days' : 'Show days'
  // A chip, with the count unless every day has it.
  const dayFlag = (label: string, count: number) => count > 0 && <StatusChip key={label} tone="danger">{count === days.length ? label : `${label} ${count}`}</StatusChip>
  const multiSite = new Set(group.days.map((d) => d.detachment_id)).size > 1 || new Set(days.map((d) => d.detachment_name ?? '—')).size > 1
  const fileable = days.filter((d) => !fileSites || fileSites.includes(d.detachment_id))
  const canJustify = rights.canSubmit && (status === 'pending_sa' || status === 'returned') && fileable.length > 0
  // A reason that still waits can be changed. A day painted from the viewer's own send has none until the page is re-read: left out.
  const changeable = status === 'for_approval' ? fileable.filter((d) => d.current_submission) : []
  const canChange = rights.canSubmit && changeable.length > 0
  // Decide / reopen are not offered when every day here is the viewer's own justification (or, for a reopen, their own decision).
  const canDecideNow = rights.canDecide && status === 'for_approval' && eligible.length > 0
  const canReopen = rights.canDecide && (status === 'approved' || status === 'rejected') && eligible.length > 0
  const refused = tooMany && (canJustify || canChange || canDecideNow || canReopen)
  // A row can hold several reasons, and one tap must not overwrite a right one: only the days carrying the newest start ticked.
  const change = () => {
    const newest = newestReason(changeable)
    actions.onJustify(group, changeable, changeable.filter((d) => !inFilter(d) || !sameReason(d.current_submission, newest)).map((d) => d.id))
  }
  const decide = (outcome: DecideOutcome) => () => actions.onDecide(group, picked, outcome)
  // Why days are left out: a waiting day only as the viewer's own reason, a decided one also as their own decision.
  const left = days.length - eligible.length
  const leftByReason = days.filter((d) => blocked(d) && (status === 'for_approval' || isOwnSubmission(d, viewerId))).length
  const leftOut = eligible.length
    ? leftByReason === left ? `The reason for ${left} of these days is your own, so those are left out.`
      : leftByReason === 0 ? `You decided ${left} of these days yourself, so those are left out.`
      : `For ${left} of these days the reason or the decision is your own, so those are left out.`
    : status === 'for_approval' ? 'You filed this reason: another approver must decide it.'
      : leftByReason === left ? 'You filed this reason: another approver must reopen it.'
      : leftByReason === 0 ? 'You made this decision: another approver must reopen it.'
      : 'For these days the reason or the decision is your own: another approver must reopen them.'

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

  const tap = layout === 'phone' ? TAP_ALWAYS : TAP_MD
  const main = refused ? undefined : canDecideNow ? (
    <Button type="button" variant="success" className={tap} disabled={picked.length === 0} onClick={decide('approved')}>Approve</Button>
  ) : canJustify ? (
    <Button type="button" className={tap} disabled={busy} onClick={() => actions.onJustify(group, fileable, fileable.filter((d) => !inFilter(d)).map((d) => d.id))}>{status === 'returned' ? 'Fix the reason' : 'Give a reason'}</Button>
  ) : canChange ? (
    <Button type="button" className={tap} disabled={busy} onClick={change}>Change the reason</Button>
  ) : undefined
  const decides = canDecideNow && !refused
  const reject = { key: 'reject', label: 'Reject', disabled: picked.length === 0, onSelect: decide('rejected') }
  const items: RowMenuItem[] = [
    ...(decides ? [{ key: 'return', label: 'Return', disabled: picked.length === 0, onSelect: decide('returned') }] : []),
    ...(canReopen && !refused ? [{ key: 'reopen', label: 'Reopen', disabled: picked.length === 0, onSelect: decide('reopen') }] : []),
    // The table has Reject beside Approve.
    ...(decides && layout === 'phone' ? [reject] : []),
    // Approve holds the main button, so the change sits here.
    ...(decides && canChange ? [{ key: 'change', label: 'Change the reason', disabled: busy, onSelect: change }] : []),
    { key: 'copy', label: 'Copy', onSelect: () => void copy() },
    { key: 'history', label: 'History', onSelect: () => actions.onHistory(group) },
    ...(listable ? [{ key: 'days', label: listLabel, onSelect: () => setOpen(!open) }] : []),
  ]

  const name = <Link href={`/dashboard/employees/${group.guard_id}/deviations`} className={`${TAP_MD} inline-flex min-w-0 items-center break-words font-medium hover:underline`}>{guardLabel(group)}</Link>
  const statusChip = <StatusChip key="status" tone={STATUS_TONE[status]}>{SECTION_TITLES[status]}</StatusChip>
  const overdueFlag = dayFlag('Overdue', days.filter((d) => d.overdue).length)
  const disciplineFlag = dayFlag('For discipline', days.filter((d) => d.rejected).length)
  const caseFlags = [
    group.repeat_this_month >= 3 && <StatusChip key="repeat" tone="danger">3+ streaks this month</StatusChip>,
    startUncertain(group) && <StatusChip key="start" tone="neutral">Start uncertain</StatusChip>,
  ].filter((c) => c !== false)
  const where = (
    <>
      <SiteDays days={days} />
      <p>Straight duty from <PhtDate ymd={group.streak_start} /></p>
    </>
  )
  const noteLines = notes.map((n) => (
    <p key={n.id} className="break-words">{status === 'returned' ? 'Returned' : 'Rejected'}{notes.length > 1 ? ` (${n.dayLabel})` : ''}: {n.text}</p>
  ))

  const under = [
    refused && <p key="many" className="text-sm text-muted-foreground">Too many days. Contact an admin.</p>,
    // Said also with the list closed: what a button sends must not be a surprise.
    left > 0 && <p key="own" className="text-sm text-muted-foreground">{leftOut}</p>,
    ticks && (picked.length < eligible.length || picked.some((d) => !inFilter(d))) && (
      <p key="ticked" className="text-sm text-muted-foreground">{picked.length} of {eligible.length} {eligible.length === 1 ? 'day' : 'days'} ticked</p>
    ),
    open && (
      <div key="days" className="space-y-2">
        <ul id={daysId} className="flex flex-wrap gap-2" aria-label="Days">
          {days.map((d) => (
            <li key={d.id} className="rounded-md border px-2 py-1 text-sm">
              <label className={`${TAP_MD} flex items-center gap-2`}>
                {ticks && <Checkbox checked={state.ticked.has(d.id) && !blocked(d)} disabled={blocked(d)} onCheckedChange={() => toggle(d.id)} aria-label={`Select ${d.work_date}`} />}
                <PhtDate ymd={d.work_date} /> <span className="text-xs text-muted-foreground">day {d.day_number}</span>
                {multiSite && <span className="text-xs text-muted-foreground">{d.detachment_name ?? '—'}</span>}
                {d.overdue && <StatusChip tone="danger">Overdue</StatusChip>}
                {d.rejected && <StatusChip tone="danger">For discipline</StatusChip>}
              </label>
            </li>
          ))}
        </ul>
        <Button type="button" variant="outline" className={TAP_MD} aria-expanded aria-controls={daysId} onClick={() => setOpen(false)}>{ticks ? 'Close day choice' : 'Hide days'}</Button>
      </div>
    ),
  ].filter(Boolean)

  const common = {
    id: `seven-day-${group.guard_id}-${group.streak_start}-${status}`, highlighted, name, main, notes: under,
    menu: <RowMenu who={guardLabel(group)} items={items} />,
  }

  if (layout === 'phone') {
    const flags = [disciplineFlag, ...caseFlags].filter(Boolean)
    return (
      <CaseRow
        {...common}
        layout="phone"
        code={group.guard_code}
        chips={overdueFlag ? [statusChip, overdueFlag] : [statusChip]}
        fact={(
          <div className="space-y-1 text-sm text-foreground">
            {flags.length > 0 && <div className="flex flex-wrap gap-1">{flags}</div>}
            {where}
            {noteLines}
            {reasons.map((r) => <p key={r.id} className="break-words">Reason{reasons.length > 1 ? ` (${r.dayLabel})` : ''}: {r.text}</p>)}
          </div>
        )}
      />
    )
  }

  return (
    <CaseRow
      {...common}
      layout="laptop"
      nameCell={(
        <>
          {group.guard_code && <p className="text-xs text-muted-foreground">{group.guard_code}</p>}
          <div className="flex flex-wrap gap-1">{statusChip}{caseFlags}</div>
        </>
      )}
      cells={[
        {
          key: 'days',
          content: (
            <>
              {where}
              {(overdueFlag || disciplineFlag) && <div className="flex flex-wrap gap-1">{overdueFlag}{disciplineFlag}</div>}
            </>
          ),
        },
        {
          key: 'reason',
          content: (
            <>
              {noteLines}
              {/* The column's heading says "Reason"; several reasons still name their days. */}
              {reasons.map((r) => <p key={r.id} className="break-words">{reasons.length > 1 ? `${r.dayLabel.charAt(0).toUpperCase()}${r.dayLabel.slice(1)}: ` : ''}{r.text}</p>)}
            </>
          ),
        },
      ]}
      extra={decides && <Button type="button" variant="destructive" className={TAP_MD} disabled={picked.length === 0} onClick={decide('rejected')}>Reject</Button>}
    />
  )
}
