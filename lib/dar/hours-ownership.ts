// How a site's DAR-owned payroll hours read to a human. One classifier feeds BOTH the
// settings row (DarEnrollmentSection) and the dashboard tag (DarDashboardTable), so the
// two can never disagree.
//
// The labels follow EFFECTIVE ownership, not the column: right after Stop (or switching
// DAR off) `dar_owns_hours_from` is NULL but today is still DAR-owned through a history
// row [from, today]. "Is today owned" is therefore a fact from SQL (`dar_owned_dates`,
// loaded server-side) and arrives here as `ownedToday` — this module never derives
// ownership from the date alone, and never reads the clock (`today` is a required arg).
import { addDaysPHT, formatShortDatePHT } from '@/lib/datetime/pht'

export type HoursOwnershipKind =
  | 'in_effect'        // DAR owns hours now, from a date on or before today
  | 'stopped'          // stopped; today still DAR-owned; no restart set
  | 'stopped_restart'  // stopped; today still DAR-owned; a future restart is set
  | 'starts'           // DAR not owning yet; a future start is set
  | 'sound_offs'       // DAR not owning; hours come from sound-offs

export type HoursOwnership = {
  kind: HoursOwnershipKind
  /** Tomorrow — the earliest start date the admin may pick while today is still owned. */
  tomorrow: string
  /** Settings-row sentence (shared label table, Decision 13/23). */
  label: string
  /** Dashboard tag text and tone (same table). */
  tag: string
  tone: 'indigo' | 'zinc'
}

export function classifyHoursOwnership(input: {
  ownedToday: boolean
  ownsHoursFrom: string | null
  today: string
}): HoursOwnership {
  const { ownedToday, ownsHoursFrom: from, today } = input
  const tomorrow = addDaysPHT(today, 1)
  const md = (d: string) => formatShortDatePHT(d)
  const full = (d: string) => formatShortDatePHT(d, { year: true })

  // A start on or before today is in effect whatever `ownedToday` says: the DB guard NULLs the
  // column the moment DAR is switched off or stopped, so a non-null past date means DAR is on
  // and owning. This keeps the label (and the Stop button) right when the ownership read failed
  // and `ownedToday` fell back to false.
  if (from != null && from <= today) {
    return { kind: 'in_effect', tomorrow, label: `Since ${full(from)}`, tag: `Hours: DAR from ${md(from)}`, tone: 'indigo' }
  }
  if (ownedToday) {
    if (from == null) {
      return { kind: 'stopped', tomorrow, label: `Stopped — DAR keeps today's hours; sound-offs fill them again from ${full(tomorrow)}`, tag: `Hours: DAR today · sound-offs from ${md(tomorrow)}`, tone: 'indigo' }
    }
    // Sound-offs fill the gap only when the restart is later than tomorrow.
    const gap = from > tomorrow ? ' (sound-offs fill the days before)' : ''
    return { kind: 'stopped_restart', tomorrow, label: `Stopped — DAR keeps today's hours; DAR restarts ${full(from)}${gap}`, tag: `Hours: DAR today · restarts ${md(from)}`, tone: 'indigo' }
  }
  if (from != null && from > today) {
    return { kind: 'starts', tomorrow, label: `Starts ${full(from)}`, tag: `Hours: DAR from ${md(from)}`, tone: 'zinc' }
  }
  return { kind: 'sound_offs', tomorrow, label: 'Not yet — hours still come from sound-offs', tag: 'Hours: sound-offs', tone: 'zinc' }
}
