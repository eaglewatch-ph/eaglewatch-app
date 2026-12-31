// Pure text formatter of the 7th-day duty report (the Copy button and the bulk copy). No React, no Supabase, no clock: the
// bulk header's date is passed in. Dates are PHT by construction (lib/datetime). The wording is fixed by the owner-approved plan:
//
//   7TH-DAY DUTY REPORT
//   Guard: <Last, First> (<guard_code or "no code">)
//   Detachment: <detachment of the first selected day>[ +N more]
//   Straight duty: <streak_start> to <last selected day> (<n> days; 7th day: <date>, <shift or "shift unknown">)[ — start uncertain]
//   SA: <SA name or —>
//   Reason: <preset label> — <text>      (or "Reason: not yet given"). A "no reliever" label also says "(asked for one)" or "(did not ask for one)".
//           Selected days whose words differ are each named: "day 7: <words>; days 8, 9: <words>".
//   Status: <Pending SA | For approval | Returned: <note> | Approved by <name> <PHT datetime> | Rejected: <note> | Mixed: <k> approved[, <r> rejected][, <m> pending]>
//   Link: <origin>/dashboard/reports/securityassistant/<client>/seven-day-duty?case=<id of first selected day>
import { addDaysPHT, diffDaysPHT, formatShortDatePHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { reasonWords } from './presets'
import type { SevenDayDay, SevenDayGroup } from './types'

const date = (d: string) => formatShortDatePHT(d, { year: true })
/** One line: a typed reason or note may hold line breaks, and a report line must stay one line. */
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()

function guardName(g: SevenDayGroup): string {
  if (g.guard_last_name && g.guard_first_name) return `${g.guard_last_name}, ${g.guard_first_name}`
  return g.guard_full_name || '—'
}

function statusLine(selected: SevenDayDay[]): string {
  const first = selected[0]
  const sameStatus = selected.every((d) => d.status === first.status)
  if (!sameStatus) {
    const approved = selected.filter((d) => d.status === 'approved').length
    const rejected = selected.filter((d) => d.status === 'rejected').length
    const pending = selected.length - approved - rejected
    // A final rejection is its own outcome (marked for discipline); the plan's "k approved, m pending" wording stays when none is rejected.
    const parts = [`${approved} approved`]
    if (rejected > 0) parts.push(`${rejected} rejected`)
    if (pending > 0 || rejected === 0) parts.push(`${pending} pending`)
    return `Mixed: ${parts.join(', ')}`
  }
  const note = oneLine(first.current_decision?.note ?? '') || '—'
  switch (first.status) {
    case 'pending_sa':
      return 'Pending SA'
    case 'for_approval':
      return 'For approval'
    case 'returned':
      return `Returned: ${note}`
    case 'approved': {
      const dec = first.current_decision
      return `Approved by ${dec?.decided_by_name ?? 'an approver'} ${formatPhtDateTime(dec?.created_at, 'medium')}`
    }
    case 'rejected':
      return `Rejected: ${note}`
    case 'void':
      return 'Void'
  }
}

/** "Start uncertain": the loader's answer, or (where none was attached) the stored flag. */
export const startUncertain = (group: Pick<SevenDayGroup, 'start_uncertain' | 'streak_bounded'>): boolean => group.start_uncertain ?? !group.streak_bounded

/** One streak's report for the selected days (any ids not in the group are ignored; no selected day gives ''). */
export function formatSevenDayCopy(group: SevenDayGroup, selectedDayIds: readonly string[], origin: string): string {
  const wanted = new Set(selectedDayIds)
  const selected = group.days
    .filter((d) => wanted.has(d.id))
    .sort((a, b) => a.work_date.localeCompare(b.work_date) || a.id.localeCompare(b.id))
  if (selected.length === 0) return ''
  const first = selected[0]
  const last = selected[selected.length - 1]

  const otherSites = new Set(selected.map((d) => d.detachment_id))
  otherSites.delete(first.detachment_id)
  const site = (first.detachment_name ?? '—') + (otherSites.size > 0 ? ` +${otherSites.size} more` : '')

  // The 7th day is streak_start + 6; its shift is only known when the day-7 row is in this group (not before the activation floor, or another client's / scope).
  const seventhDate = addDaysPHT(group.streak_start, 6)
  const seventhShift = group.days.find((d) => d.day_number === 7)?.shift
  const span = diffDaysPHT(group.streak_start, last.work_date) + 1

  const submitters = [...new Set(selected.map((d) => d.current_submission?.submitted_by_name).filter((n): n is string => !!n))]
  // One Reason line for all selected days: days filed with different words are each named, never one day's reason for all.
  const reasons = new Map<string, number[]>()
  for (const { current_submission: s, day_number } of selected) {
    const words = s ? reasonWords({ ...s, reason_text: oneLine(s.reason_text) }) : 'not yet given'
    reasons.set(words, [...(reasons.get(words) ?? []), day_number])
  }
  const reason = reasons.size === 1 ? [...reasons.keys()][0] : [...reasons].map(([words, days]) => `${days.length === 1 ? 'day' : 'days'} ${days.join(', ')}: ${words}`).join('; ')

  const base = origin.replace(/\/+$/, '')
  return [
    '7TH-DAY DUTY REPORT',
    `Guard: ${guardName(group)} (${group.guard_code || 'no code'})`,
    `Detachment: ${site}`,
    `Straight duty: ${date(group.streak_start)} to ${date(last.work_date)} (${span} days; 7th day: ${date(seventhDate)}, ${seventhShift || 'shift unknown'})${startUncertain(group) ? ' — start uncertain' : ''}`,
    `SA: ${submitters.length ? submitters.join(', ') : '—'}`,
    `Reason: ${reason}`,
    `Status: ${statusLine(selected)}`,
    `Link: ${base}/dashboard/reports/securityassistant/${group.client_kind}/seven-day-duty?case=${first.id}`,
  ].join('\n')
}

/** One streak and the days of it that the list shows. */
export type SevenDayCopyItem = { group: SevenDayGroup; dayIds: readonly string[] }

/** The shown days of every item, void days never, as one block each under a header with the count and today's PHT date (passed in: no clock here). */
export function formatSevenDayBulkCopy(items: readonly SevenDayCopyItem[], origin: string, todayPht: string): string {
  const blocks = items
    .map(({ group, dayIds }) => formatSevenDayCopy(group, group.days.filter((d) => d.status !== 'void' && dayIds.includes(d.id)).map((d) => d.id), origin))
    .filter((b) => b !== '')
  return [`7TH-DAY DUTY REPORT — ${blocks.length} streak(s) — ${date(todayPht)}`, ...blocks].join('\n\n')
}
