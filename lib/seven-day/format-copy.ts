// Pure text formatter of the 7th-day duty report (the Copy button and the bulk copy). No React, no Supabase, no clock: the
// bulk header's date is passed in. Dates are PHT by construction (lib/datetime). The wording is fixed by the owner-approved plan:
//
//   7TH-DAY DUTY REPORT
//   Guard: <Last, First> (<guard_code or "no code">)
//   Detachment: <detachment of the first selected day>[ +N more]
//   Straight duty: <streak_start> to <last selected day> (<n> days; 7th day: <date>, <shift or "shift unknown">)[ — start uncertain]
//   SA: <SA name or —>
//   Reason: <preset label> — <text>      (or "Reason: not yet given"). A "no reliever" label also says "(asked for one)" or "(did not ask for one)",
//           or "(reliever answers differ by day)" when the selected days with that reason do not share one answer.
//   Status: <Pending SA | For approval | Returned: <note> | Approved by <name> <PHT datetime> | Rejected: <note> | Mixed: <k> approved[, <r> rejected][, <m> pending]>
//   Link: <origin>/dashboard/reports/securityassistant/<client>/seven-day-duty?case=<id of first selected day>
import { addDaysPHT, diffDaysPHT, formatShortDatePHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { REASON_PRESET_LABELS, asksForReliever, reasonWords } from './presets'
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
  const submission = selected.map((d) => d.current_submission).find((s) => s != null)
  // One Reason line for all selected days: a reliever answer is printed only when every "no reliever" day carries the same one.
  const answers = new Set(selected.flatMap(({ current_submission: s }) => (s && asksForReliever(s.reason_preset) ? [s.reliever_asked ?? null] : [])))
  const differ = !!submission && asksForReliever(submission.reason_preset) && answers.size > 1
  let reason = submission
    ? reasonWords({ ...submission, reason_text: oneLine(submission.reason_text), reliever_asked: differ ? null : submission.reliever_asked })
    : 'not yet given'
  if (differ) reason = reason.replace(REASON_PRESET_LABELS.no_reliever, (label) => `${label} (reliever answers differ by day)`)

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
