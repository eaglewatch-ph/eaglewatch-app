// lib/dmc/supervisor-view.ts
//
// Pure, client-safe rules of the supervisors' portal DMC (DtrPivotTable's `supervisorView`).
import type { DmcBlankDay, DmcDarHold, DmcGuardRow } from '@/lib/dmc/cell-types'

/** Guards present on one shift of a date. Pass ALL the site's guards, never the ones a search or filter kept. */
export function presentOnShift(guards: readonly DmcGuardRow[], date: string, shift: 'DS' | 'NS'): number {
  return guards.filter((g) => {
    const c = g.days[date]
    return !!c && c.status === 'present' && c.shift === shift
  }).length
}

/** Names of the guards present on a date with neither DS nor NS chosen: they count in neither shift's row. */
export function presentWithNoShift(guards: readonly DmcGuardRow[], date: string): string[] {
  return guards.filter((g) => {
    const c = g.days[date]
    return !!c && c.status === 'present' && c.shift !== 'DS' && c.shift !== 'NS'
  }).map((g) => g.guardName)
}

export type ShiftFill = 'short' | 'over' | 'neutral'

/** Guards missing on a finished shift. An unfinished or future shift may still fill, so it has no gap yet. */
export function shiftGap(present: number, authorized: number, finished: boolean): number {
  return finished ? Math.max(0, authorized - present) : 0
}

/**
 * `short` is judged only for a shift with a gap (shiftGap). Nor is it short while the guards present with no shift chosen (`noShift`)
 * could fill every gap of the date: this shift's and the other shift's (`otherGap`), as one such guard can fill only one of them.
 */
export function shiftFill(present: number, authorized: number, finished: boolean, noShift = 0, otherGap = 0): ShiftFill {
  if (present > authorized) return 'over'
  const gap = shiftGap(present, authorized, finished)
  return gap > 0 && gap + otherGap > noShift ? 'short' : 'neutral'
}

export type DarLine = { detachment_id: string; work_date: string; guard_id: string | null; draft_or_submitted: string }
export type DutyRecord = { guard_id: string; work_date: string; detachment_id: string | null }

export type BlankDayFacts = {
  /** `detachment|date` whose DAR is fully submitted: at least one submitted / amended line and no line still draft ("Off"). */
  submitted: Set<string>
  /** `detachment|date` with at least one submitted / amended line, even beside a draft one: its duty cells exist (darHolds). */
  filed: Set<string>
  /** `detachment|guard|date` named on a submitted or amended DAR line. */
  listed: Set<string>
  /** `guard|date` -> the site of the guard's duty record (null: a record with no post). dtr_entries is unique per guard and day. */
  records: Map<string, string | null>
  /** guard id -> employees.start_date. A guard missing here is unknown and never reads "Off". */
  startDates: Map<string, string | null>
  /** `guard|work date` of a live sound-off at any site. */
  soundedOff: Set<string>
}

export function buildBlankDayFacts(
  lines: readonly DarLine[],
  records: readonly DutyRecord[],
  starts: readonly { id: string; start_date: string | null }[],
  soundoffs: readonly { guard_id: string; work_date: string }[],
): BlankDayFacts {
  const submitted = new Set<string>()
  const drafts = new Set<string>()
  const listed = new Set<string>()
  for (const l of lines) {
    const day = `${l.detachment_id}|${l.work_date}`
    if (l.draft_or_submitted === 'draft') { drafts.add(day); continue }
    if (l.draft_or_submitted !== 'submitted' && l.draft_or_submitted !== 'amended') continue
    submitted.add(day)
    if (l.guard_id) listed.add(`${l.detachment_id}|${l.guard_id}|${l.work_date}`)
  }
  const filed = new Set(submitted)
  for (const day of drafts) submitted.delete(day)
  return {
    submitted,
    filed,
    listed,
    records: new Map(records.map((r) => [`${r.guard_id}|${r.work_date}`, r.detachment_id])),
    startDates: new Map(starts.map((s) => [s.id, s.start_date])),
    soundedOff: new Set(soundoffs.map((s) => `${s.guard_id}|${s.work_date}`)),
  }
}

/**
 * The dates of one site whose shortage cannot be judged. A DAR-owned date has duty cells only once its DAR is submitted:
 * "unsubmitted" until then, "unchecked" when the DAR could not be read (`facts` null) or ownership itself is unknown.
 */
export function darHolds(input: {
  facts: BlankDayFacts | null
  detachmentId: string
  ownedDates: ReadonlySet<string> | undefined
  ownershipUnknown: boolean
  dates: readonly string[]
}): Record<string, DmcDarHold> {
  const { facts, detachmentId, ownedDates, ownershipUnknown, dates } = input
  const out: Record<string, DmcDarHold> = {}
  for (const date of dates) {
    if (ownershipUnknown) out[date] = 'unchecked'
    else if (!ownedDates?.has(date)) continue
    else if (!facts) out[date] = 'unchecked'
    else if (!facts.filed.has(`${detachmentId}|${date}`)) out[date] = 'unsubmitted'
  }
  return out
}

/**
 * What a rostered guard's empty dates at one site read: "off" (not on the submitted DAR), "elsewhere" (a duty record at another site)
 * or nothing (the grey "x" stays). `facts` null = a read failed: never guess.
 */
export function blankDays(input: {
  facts: BlankDayFacts | null
  detachmentId: string
  guard: Pick<DmcGuardRow, 'guardId' | 'days'>
  dates: readonly string[]
  today: string
  /** Dates with a sound-off suggestion (the "≈" cell). */
  suggested?: Record<string, unknown>
  /** False when the sound-off comparisons could not be read: a suggestion may be hidden. */
  allowOff: boolean
}): Record<string, DmcBlankDay> {
  const { facts, detachmentId, guard, dates, today, suggested, allowOff } = input
  const out: Record<string, DmcBlankDay> = {}
  if (!facts) return out
  const { guardId } = guard
  const startDate = facts.startDates.get(guardId)
  for (const date of dates) {
    if (guard.days[date]) continue
    const at = facts.records.get(`${guardId}|${date}`)
    if (at && at !== detachmentId) { out[date] = 'elsewhere'; continue }
    // A record at this site that the grid does not show is still a record.
    if (at === detachmentId || !allowOff || date >= today || suggested?.[date] || facts.soundedOff.has(`${guardId}|${date}`)) continue
    if (startDate === undefined || (startDate !== null && date < startDate)) continue
    if (facts.submitted.has(`${detachmentId}|${date}`) && !facts.listed.has(`${detachmentId}|${guardId}|${date}`)) out[date] = 'off'
  }
  return out
}

/** A total with thousands separators ("1,248.5"). */
export function formatTotal(n: number): string {
  return n.toLocaleString('en-PH', { maximumFractionDigits: 2 })
}
