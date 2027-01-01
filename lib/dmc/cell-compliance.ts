// lib/dmc/cell-compliance.ts
//
// Pure: the sound-off compliance violations of ONE DTR cell (guard + work date), for the McDonald's "Store & compliance" section.
// The action (cell-compliance-action.ts) only gathers the rows; every rule lives here so it is unit-testable.
//
// Rules:
//   late_start               OWNER DECISION 2026-12-14: the guard's Start sound-off is MORE than 15 minutes after the store's own
//                            shift start (expectedShiftWindows startH, for the guard's shift), PHT. Exactly 15 min is not late. The
//                            comparison is minute-of-day in PHT, the difference wrapped into (-720, 720] minutes exactly as the view
//                            does: a night shift saved at 18:00 with a Start at 00:40 the next day is 6 h 40 min late, and a saved
//                            00:00 with a Start at 23:55 is 5 minutes early. An SA-backfilled Start (a noon-PHT date anchor, not a
//                            real filing time) or a shift with no window raises no flag.
//                            Only a SAVED (explicit) window is checked, as the view does (20270219100400_noncompliance_late_start_pht.sql):
//                            a derived window (shift_cutoff_time / 7 AM default) raises no flag; the action tells the user so instead.
//   missing_start / missing_end / sa_corrected_no_soundoff / missed_day_off_soundoff
//                            the definitions of the view v_dtr_noncompliance_incidents (20261109100001_non_compliance_view.sql):
//                              missing_start  present, time_in NULL, time_out set
//                              missing_end    present, time_in set, time_out NULL, work_date before today PHT
//                              sa_corrected_no_soundoff  edit_reason_code = 'no_soundoff_submitted'
//                              missed_day_off day_off with no day-off sound-off of the guard on that PHT date
//                            missing_start / missing_end are sound-off-flow rules: a DAR-sourced entry (source = 'dar') carries its
//                            hours from the DAR, so it is never flagged for them.
import { isNoonPhtAnchor } from '@/lib/datetime/pht'
import type { WindowSource } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

export const LATE_GRACE_MINUTES = 15
/** The difference between a Start and the shift start is wrapped into (-HALF_DAY_MINUTES, HALF_DAY_MINUTES], as the view does. */
const HALF_DAY_MINUTES = 12 * 60

export type CellViolationKind =
  | 'late_start'
  | 'missing_start'
  | 'missing_end'
  | 'sa_corrected_no_soundoff'
  | 'missed_day_off_soundoff'

export type CellViolation = { kind: CellViolationKind; text: string }

export type CellEntryFacts = {
  status: string | null
  shift: string | null
  time_in: string | null
  time_out: string | null
  source: string | null
  edit_reason_code: string | null
}

const PHT_OFFSET_MS = 8 * 3600 * 1000

/** "6:32 AM" for a minute of the PHT day (0..1439). */
function clockLabel(minuteOfDay: number): string {
  const m = ((Math.round(minuteOfDay) % 1440) + 1440) % 1440
  const h = Math.floor(m / 60)
  const mm = m % 60
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h
  return `${h12}:${String(mm).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`
}

/** The PHT wall-clock minute of an instant (no runtime-local getters). */
function phtMinuteOfDay(ms: number): number {
  return Math.floor((((ms + PHT_OFFSET_MS) % 86400000) + 86400000) % 86400000 / 60000)
}

/** A Start's minute of the day against a shift start's, the difference wrapped into (-720, 720] (as v_dtr_noncompliance_incidents). */
export function wrappedStartDiff(startedMinute: number, startMinute: number): number {
  return ((((startedMinute - startMinute + HALF_DAY_MINUTES - 1) % 1440) + 1440) % 1440) - (HALF_DAY_MINUTES - 1)
}

/**
 * Minutes a Start sound-off came after the store's shift start, with the labels for the message; null when it is not comparable.
 * The Start's PHT minute of the day against the shift start's minute of the day, the difference wrapped into (-720, 720] (the same rule
 * as v_dtr_noncompliance_incidents). Does NOT apply the grace: callers compare with LATE_GRACE_MINUTES (kept separate so "exactly 15"
 * is one visible boundary).
 */
export function minutesAfterShiftStart(input: {
  startedAt: string
  /** The store's shift start as a decimal clock hour (ShiftWindow.startH); may exceed 24 for a derived window. */
  startH: number
}): { minutes: number; startedLabel: string; storeStartLabel: string } | null {
  const startedMs = new Date(input.startedAt).getTime()
  if (Number.isNaN(startedMs) || !Number.isFinite(input.startH)) return null
  if (isNoonPhtAnchor(input.startedAt)) return null
  // Whole-minute precision (seconds dropped, like the Start's label). A derived night start can be 24+ (a DS window ending at midnight).
  const startMinute = ((Math.round(input.startH * 60) % 1440) + 1440) % 1440
  const startedMinute = phtMinuteOfDay(startedMs)
  return {
    minutes: wrappedStartDiff(startedMinute, startMinute),
    startedLabel: clockLabel(startedMinute),
    storeStartLabel: clockLabel(startMinute),
  }
}

export function computeCellViolations(input: {
  workDate: string
  /** Today in PHT, from the server: missing_end only applies to dates before it. */
  today: string
  entry: CellEntryFacts | null
  /** The cell's live Start sound-off, if any. */
  start: { submittedAt: string; shift: string | null } | null
  /** The guard has a day-off sound-off on this PHT date (any store, as the view reads it). */
  hasDayOffSoundoff: boolean
  /** The store's window for the guard's shift (null = the store has no post on it: no late check). Only an 'explicit' (saved) window is checked. */
  window: { startH: number; source: WindowSource } | null
}): CellViolation[] {
  const { workDate, today, entry, start, hasDayOffSoundoff, window } = input
  const out: CellViolation[] = []
  if (start && window && window.source === 'explicit') {
    const gap = minutesAfterShiftStart({ startedAt: start.submittedAt, startH: window.startH })
    if (gap && gap.minutes > LATE_GRACE_MINUTES) {
      out.push({
        kind: 'late_start',
        text: `Late by ${gap.minutes} min (started ${gap.startedLabel}, store start ${gap.storeStartLabel})`,
      })
    }
  }
  if (!entry) return out
  const fromDar = entry.source === 'dar'
  if (entry.status === 'present') {
    if (!fromDar && !entry.time_in && entry.time_out) out.push({ kind: 'missing_start', text: 'Missing start sound-off' })
    if (!fromDar && entry.time_in && !entry.time_out && workDate < today) out.push({ kind: 'missing_end', text: 'Missing end sound-off' })
  }
  if (entry.edit_reason_code === 'no_soundoff_submitted') {
    out.push({ kind: 'sa_corrected_no_soundoff', text: 'Corrected by an SA with no sound-off submitted' })
  }
  if (entry.status === 'day_off' && !hasDayOffSoundoff) {
    out.push({ kind: 'missed_day_off_soundoff', text: 'Day off without a day-off sound-off' })
  }
  return out
}

/** A counted duty day is "lacking" under 2 UIRs: v_uir_deviations' own rule (`where s.uir_count < 2`, 20260622130001_uir_ci_soft_delete.sql:94-95). */
export const UIR_LACKING_BELOW = 2
