// lib/store-shifts/dq-evidence.ts
//
// Pure aggregation of guard_soundoffs rows into per-(detachment, shift)
// evidence for the store-shifts Data-quality Fix dialog: how many shifts were
// actually worked in the lookback window, the whole start hour that fits the
// sign-ins best (pickStart), when guards usually clock out (PHT, rounded to the
// nearest hour, modal), and the last day anyone sounded off.
// guard_soundoffs.shift is 'DS' | 'NS'; type is 'start' | 'end' | 'day_off'.

import { dayOfWeekPHT, isNoonPhtAnchor, phtDateOf } from '@/lib/datetime/pht'
import { LATE_GRACE_MINUTES, wrappedStartDiff } from '@/lib/dmc/cell-compliance'
import { MAX_LATE_SHARE, MIN_SHARE, SOME_MIN_STARTS } from './evidence-strength'

export type EvShift = 'day' | 'night'

export interface SoundoffEvidenceRow {
  detachment_id: string
  shift: string | null
  type: string | null
  submitted_at: string
  /** staff-filed: an End's time is then derived, not recorded */
  filed_on_behalf?: boolean | null
}

export interface ShiftEvidence {
  /** count of `start` sound-offs in the lookback window */
  soundoffs45d: number
  /** how many of them carry a sign-in time (not an SA-entered noon placeholder) */
  timedStarts: number
  /** The suggested whole start hour (suggestStart): not always the usual clock-in, since guards sign in early.
   *  null when no start carries a clock-in time (none, or only SA-entered noon placeholders). */
  modalStartHour: number | null
  /** how many start sound-offs fit it: at most the late grace after it, less than 60 min before it */
  modalStartCount: number
  /** share of timed start sound-offs that hour would mark late; null with none */
  lateShare: number | null
  /** true when the hour is one later than the rounded usual clock-in, to keep late marks down */
  startMoved: boolean
  /** true when the hour was moved although most of the timed starts it was picked from were on time for the earlier one */
  mostOnTimeEarlier: boolean
  /** set when weekends fit a different hour (the weekday one is then suggested) */
  weekendStartHour: number | null
  /** count of `end` sound-offs in the lookback window, noon placeholders left out */
  ends: number
  /** how many of those end sound-offs fall on modalEndHour */
  modalEndCount: number
  modalEndHour: number | null
  /** PHT date of the latest sound-off of any type on this shift */
  lastSoundoffDate: string | null
}

export const EMPTY_SHIFT_EVIDENCE: ShiftEvidence = {
  soundoffs45d: 0, timedStarts: 0, modalStartHour: null, modalStartCount: 0, lateShare: null, startMoved: false, mostOnTimeEarlier: false, weekendStartHour: null, ends: 0, modalEndCount: 0, modalEndHour: null, lastSoundoffDate: null,
}

/** How many PHT calendar days of sound-offs feed the evidence, counting today
 *  (today − 44 … today). Every user-facing "45 days" string interpolates this. */
export const EVIDENCE_LOOKBACK_DAYS = 45

// lib/datetime/pht.ts exports no offset constant or hour helper (its own
// helpers inline 8 * 3600 * 1000); this is the single local copy, for the
// minute-of-day helper below only. Dates go through phtDateOf.
const PHT_OFFSET_MS = 8 * 3600 * 1000

/** PHT minute of the day, seconds dropped (as the late-start rule reads it). */
function phtMinute(iso: string): number {
  const d = new Date(new Date(iso).getTime() + PHT_OFFSET_MS)
  return d.getUTCHours() * 60 + d.getUTCMinutes()
}

const roundedHour = (minute: number): number => Math.floor((minute + 30) / 60) % 24

export function phtRoundedHour(iso: string): number {
  return roundedHour(phtMinute(iso))
}

export function hhmm(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`
}

function modal(hours: number[]): { hour: number | null; count: number } {
  if (hours.length === 0) return { hour: null, count: 0 }
  const counts = new Map<number, number>()
  for (const h of hours) counts.set(h, (counts.get(h) ?? 0) + 1)
  let best: number | null = null
  let bestN = -1
  for (const [h, n] of [...counts.entries()].sort((a, b) => a[0] - b[0])) {
    if (n > bestN) { best = h; bestN = n }
  }
  return { hour: best, count: Math.max(bestN, 0) }
}

/** `anchor`: entered later by an SA, stamped 12:00:00 as a date only (the late-start rule skips it too). */
type Start = { minute: number; weekend: boolean; anchor: boolean }

/** A sign-in this many minutes (or more) before an hour does not fit it. */
const EARLY_MINUTES = 60

/** Signed minutes from a whole hour to a sign-in, wrapped as the late-start rule does: exactly 12 h is late. */
const minutesAfter = (minute: number, hour: number): number => wrappedStartDiff(minute, hour * 60)

const lateShareAt = (starts: Start[], hour: number): number =>
  starts.filter((s) => minutesAfter(s.minute, hour) > LATE_GRACE_MINUTES).length / starts.length

const fitting = (starts: Start[], hour: number): number =>
  starts.filter((s) => {
    const after = minutesAfter(s.minute, hour)
    return after <= LATE_GRACE_MINUTES && after > -EARLY_MINUTES
  }).length

/** The rounded usual clock-in, or one hour later when that would mark too many late and the later hour would not. */
function pickStart(starts: Start[]): { hour: number; moved: boolean; mostOnTimeEarlier: boolean } {
  const usual = modal(starts.map((s) => roundedHour(s.minute))).hour as number
  const next = (usual + 1) % 24
  const lateAtUsual = lateShareAt(starts, usual)
  return lateAtUsual > MAX_LATE_SHARE && lateShareAt(starts, next) <= MAX_LATE_SHARE
    ? { hour: next, moved: true, mostOnTimeEarlier: lateAtUsual < 0.5 }
    : { hour: usual, moved: false, mostOnTimeEarlier: false }
}

type StartSuggestion = Pick<ShiftEvidence, 'timedStarts' | 'modalStartHour' | 'modalStartCount' | 'lateShare' | 'startMoved' | 'mostOnTimeEarlier' | 'weekendStartHour'>

/** One hour for the shift. When weekdays and weekends each clearly have their own, the weekday one (owner
 *  decision 2026-12-29) with the weekend one recorded; otherwise the pick over every sign-in. */
function suggestStart(starts: Start[]): StartSuggestion {
  if (starts.length === 0) return { timedStarts: 0, modalStartHour: null, modalStartCount: 0, lateShare: null, startMoved: false, mostOnTimeEarlier: false, weekendStartHour: null }
  const weekdays = starts.filter((s) => !s.weekend)
  const weekends = starts.filter((s) => s.weekend)
  let split: { pick: ReturnType<typeof pickStart>; weekendHour: number } | null = null
  if (weekdays.length >= SOME_MIN_STARTS && weekends.length >= SOME_MIN_STARTS) {
    const week = pickStart(weekdays)
    const end = pickStart(weekends)
    if (week.hour !== end.hour
      && fitting(weekdays, week.hour) / weekdays.length >= MIN_SHARE
      && fitting(weekends, end.hour) / weekends.length >= MIN_SHARE) split = { pick: week, weekendHour: end.hour }
  }
  const { hour, moved, mostOnTimeEarlier } = split?.pick ?? pickStart(starts)
  return {
    timedStarts: starts.length,
    modalStartHour: hour,
    modalStartCount: fitting(starts, hour),
    lateShare: lateShareAt(starts, hour),
    startMoved: moved,
    mostOnTimeEarlier,
    weekendStartHour: split?.weekendHour ?? null,
  }
}

const SHIFT_OF: Record<string, EvShift> = { DS: 'day', NS: 'night' }

export function aggregateSoundoffEvidence(rows: SoundoffEvidenceRow[]): Map<string, Record<EvShift, ShiftEvidence>> {
  type Acc = { starts: Start[]; ends: number[]; last: string | null }
  const acc = new Map<string, Record<EvShift, Acc>>()
  for (const r of rows) {
    // hasOwn: a plain-object lookup would hand back Object.prototype members
    // ('constructor', 'toString') for those shift strings.
    const shift = r.shift && Object.hasOwn(SHIFT_OF, r.shift) ? SHIFT_OF[r.shift] : undefined
    if (!shift) continue
    // An unparseable timestamp would throw a RangeError in the date helpers.
    if (Number.isNaN(new Date(r.submitted_at).getTime())) continue
    let byShift = acc.get(r.detachment_id)
    if (!byShift) {
      byShift = { day: { starts: [], ends: [], last: null }, night: { starts: [], ends: [], last: null } }
      acc.set(r.detachment_id, byShift)
    }
    const a = byShift[shift]
    const d = phtDateOf(r.submitted_at)
    if (r.type === 'start') {
      const dow = dayOfWeekPHT(d)
      a.starts.push({ minute: phtMinute(r.submitted_at), weekend: dow === 0 || dow === 6, anchor: isNoonPhtAnchor(r.submitted_at) })
    } else if (r.type === 'end' && !r.filed_on_behalf && !isNoonPhtAnchor(r.submitted_at)) a.ends.push(phtRoundedHour(r.submitted_at))
    if (!a.last || d > a.last) a.last = d
  }
  const out = new Map<string, Record<EvShift, ShiftEvidence>>()
  for (const [detId, byShift] of acc) {
    const toEv = (a: Acc): ShiftEvidence => {
      const end = modal(a.ends)
      return {
        soundoffs45d: a.starts.length,
        // A placeholder proves the shift was worked, not when: only timed starts suggest an hour.
        // (The same for ends, above.)
        ...suggestStart(a.starts.filter((s) => !s.anchor)),
        ends: a.ends.length,
        modalEndCount: end.count,
        modalEndHour: end.hour,
        lastSoundoffDate: a.last,
      }
    }
    out.set(detId, { day: toEv(byShift.day), night: toEv(byShift.night) })
  }
  return out
}
