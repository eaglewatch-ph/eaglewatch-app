// lib/sa-payroll/duty-ledger.ts
// Pure SA-payroll Duty Ledger engine. Owns EVERY number on the payroll
// surfaces: sound-off pairing, regular/OT split, activity interval unions,
// gap-based idle, cover-up (guard-duty) precedence, and start-date
// attribution. No I/O — ledger-loader.ts fetches rows and calls
// buildDutyLedger. All date math is PHT (UTC+8 fixed, no DST).
//
// Locked rules (spec 2026-07-02, owner-approved):
// - a bare day-off = 0 hours; worked = paired start→end duration, exact minutes
// - rest-day work folds in: logged activity ON a declared day-off (manpower
//   monitoring, DTR / data encoding) counts as regular worked time (OT only
//   past the threshold), net of any duty already paid + cover-up that day
// - unpaired start / orphan end = 0 hours + blocks period submission
// - overnight duty attributes wholly to the START date
// - guard cover-up precedes SA duty: overlap deducted from the SA side
// - idle is insight-only; OT threshold + point-event credit are settings

import {
  type Interval,
  unionIntervals,
  intersectIntervals,
  subtractIntervals,
  totalMins,
} from './intervals'

export type LedgerSettings = {
  regularDutyHours: number      // sa_payroll_regular_duty_hours (default 12)
  pointEventCreditMins: number  // sa_payroll_point_event_credit_mins (default 60)
  idleMinGapMins: number        // sa_payroll_idle_min_gap_mins (default 0 = off)
}

/** Settings for callers that only read `openDuties` (the scan, the nudge, the anomaly rule): the pairing never depends on them, so
 *  there is ONE shared definition instead of a literal per caller. */
export const PAIRING_SETTINGS: LedgerSettings = { regularDutyHours: 12, pointEventCreditMins: 60, idleMinGapMins: 0 }

export type ActivityBucket = 'mcdo' | 'operation' | 'admin'
export type ActivityKind = 'inspection_sp' | 'inspection_det' | 'other_activity' | 'incident'
export type DutyFlag = 'dayoff_conflict' | 'coverup_overlap' | 'dayoff_work'

export type SoundoffInput = {
  id?: string                         // sa_soundoffs.id — threads through to OpenDuty
  submittedAt: string                 // ISO timestamptz
  type: 'start' | 'end'
  status: 'on_duty' | 'day_off'
  shift: 'DS' | 'NS' | null
}

export type ActivityInput = {
  kind: ActivityKind
  bucket: ActivityBucket
  startAt: string
  endAt: string | null                // null = timestamp-only event → credit applies
}

export type CoverupInput = {
  dtrEntryId: string
  workDate: string                    // dtr_entries.work_date (PHT date)
  detachmentName: string
  clientName: string
  shift: string | null
  timeIn: string | null               // ISO timestamptz
  timeOut: string | null
  hoursWorked: number | null
  deepLink: string | null
  scopeKey: string                    // post + store the cell is at (coverupScopeKey): what a pay review is saved against
}

export type LedgerInput = {
  periodStart: string                 // PHT dates, inclusive
  periodEnd: string
  soundoffs: SoundoffInput[]          // fetched period ± 1 day
  activities: ActivityInput[]         // fetched period ± 1 day
  coverups: CoverupInput[]            // fetched period ± 1 day
  settings: LedgerSettings
}

export type Duty = {
  startAt: string
  endAt: string
  workDate: string                    // PHT date of startAt — attribution day
  shift: 'DS' | 'NS' | null
  durationMins: number                // NET of cover-up overlap
  regularMins: number
  otMins: number
  activeMins: number
  idleMins: number
  idleGaps: Array<{ startAt: string; endAt: string; mins: number }>
  coverupOverlapMins: number
  flags: DutyFlag[]
}

export type OpenDuty = { id?: string; at: string; kind: 'unpaired_start' | 'orphan_end'; workDate: string }
export type DayOff = { workDate: string }

export type CoverUp = {
  workDate: string
  detachmentName: string
  clientName: string
  shift: string | null
  timeIn: string | null
  timeOut: string | null
  hours: number
  dtrEntryId: string
  deepLink: string | null
  scopeKey: string                    // not hashed (ledger-fingerprint IDENTITY_KEYS): moving the cell is not a pay change
}

export type ActivitySpan = {
  bucket: ActivityBucket
  kind: ActivityKind
  startAt: string
  endAt: string
  mins: number
  offDuty: boolean                    // touches no duty window
}

export type LedgerTotals = {
  workedMins: number
  regularMins: number
  otMins: number
  activeMins: number
  idleMins: number
  bucketMins: { mcdo: number; operation: number; admin: number }
  dayOffCount: number
  coverupCount: number
  coverupMins: number
  openDutyCount: number
  /** Worked minutes that fell on a declared day-off (folded into workedMins). */
  dayOffWorkMins: number
}

export type LedgerSummary = {
  duties: Duty[]
  openDuties: OpenDuty[]
  /** Structural and time-independent: index into openDuties of the SA's LAST open
   *  Start — nothing came after it that could close or displace it, so a later End
   *  could still pair with it. -1 = none. on-duty-now.ts adds the clock (< 24h old)
   *  to decide whether the SA is simply still on shift. Not in the fingerprint. */
  pairableOpenIdx: number
  /** Set only by on-duty-now.ts (it needs a clock; this engine has none). The SA is
   *  still on shift: that Start is NOT in openDuties / totals.openDutyCount.
   *  Not in the fingerprint. */
  onDutyNow?: OpenDuty | null
  dayOffs: DayOff[]
  coverUps: CoverUp[]
  activities: ActivitySpan[]
  totals: LedgerTotals
}

const MIN_MS = 60_000
const HOUR_MS = 60 * MIN_MS
/** A Start pairs with an End up to this long after it. */
export const DAY24_MS = 24 * HOUR_MS
const PHT_OFFSET_MS = 8 * HOUR_MS

/** PHT calendar date of an ISO timestamp. */
export function phtDateOf(iso: string): string {
  return new Date(Date.parse(iso) + PHT_OFFSET_MS).toISOString().slice(0, 10)
}

type Ev = { id?: string; t: number; iso: string; type: 'start' | 'end'; shift: 'DS' | 'NS' | null }

export function buildDutyLedger(input: LedgerInput): LedgerSummary {
  const { periodStart, periodEnd, settings } = input
  const inPeriod = (d: string) => d >= periodStart && d <= periodEnd

  // --- split day-offs out of the pairing stream --------------------------
  const dayOffDates = new Set<string>()
  const events: Ev[] = []
  for (const s of input.soundoffs) {
    if (s.status === 'day_off') {
      dayOffDates.add(phtDateOf(s.submittedAt))
      continue
    }
    events.push({ id: s.id, t: Date.parse(s.submittedAt), iso: s.submittedAt, type: s.type, shift: s.shift })
  }
  events.sort((a, b) => a.t - b.t)

  // --- pairing: a start opens; the next end within 24h closes ------------
  const pairs: Array<{ start: Ev; end: Ev }> = []
  const openAll: OpenDuty[] = []
  let open: Ev | null = null
  const openDuty = (ev: Ev): OpenDuty => ({ id: ev.id, at: ev.iso, kind: 'unpaired_start', workDate: phtDateOf(ev.iso) })
  const flushOpen = (ev: Ev) => openAll.push(openDuty(ev))
  let pairableOpen: OpenDuty | null = null
  for (const ev of events) {
    if (ev.type === 'start') {
      if (open && ev.t - open.t > DAY24_MS) {
        // the old start can never pair any more — flush it, this one opens
        flushOpen(open)
        open = ev
      } else if (open) {
        // two starts in a row: the FIRST stays open and pairs; flag the stray
        openAll.push({ id: ev.id, at: ev.iso, kind: 'unpaired_start', workDate: phtDateOf(ev.iso) })
      } else {
        open = ev
      }
    } else {
      if (open && ev.t >= open.t && ev.t - open.t <= DAY24_MS) {
        pairs.push({ start: open, end: ev })
        open = null
      } else if (open) {
        // end arrived, but too late to pair — both sides are broken
        flushOpen(open)
        openAll.push({ id: ev.id, at: ev.iso, kind: 'orphan_end', workDate: phtDateOf(ev.iso) })
        open = null
      } else {
        openAll.push({ id: ev.id, at: ev.iso, kind: 'orphan_end', workDate: phtDateOf(ev.iso) })
      }
    }
  }
  if (open) {
    pairableOpen = openDuty(open)
    openAll.push(pairableOpen)
  }

  // --- cover-ups: windows + stat rows -------------------------------------
  const coverupIntervals: Interval[] = []
  const coverUps: CoverUp[] = []
  for (const c of input.coverups) {
    let windowMins = 0
    if (c.timeIn && c.timeOut) {
      const start = Date.parse(c.timeIn)
      const end = Date.parse(c.timeOut)
      if (end > start) {
        coverupIntervals.push({ start, end })
        windowMins = Math.round((end - start) / MIN_MS)
      }
    }
    if (!inPeriod(c.workDate)) continue
    const hours = c.hoursWorked ?? Math.round((windowMins / 60) * 100) / 100
    coverUps.push({
      workDate: c.workDate,
      detachmentName: c.detachmentName,
      clientName: c.clientName,
      shift: c.shift,
      timeIn: c.timeIn,
      timeOut: c.timeOut,
      hours,
      dtrEntryId: c.dtrEntryId,
      deepLink: c.deepLink,
      scopeKey: c.scopeKey,
    })
  }
  const coverupUnion = unionIntervals(coverupIntervals)

  // --- activity intervals (credit expands point events) -------------------
  const creditMs = settings.pointEventCreditMins * MIN_MS
  const rawDutyIntervals: Interval[] = pairs.map((p) => ({ start: p.start.t, end: p.end.t }))
  const activityIntervals: Interval[] = []
  // Activity intervals grouped by their PHT start date — the day-off-work pass
  // below reads this to fold rest-day activity into worked hours.
  const activityIntervalsByDate = new Map<string, Interval[]>()
  const spans: ActivitySpan[] = []
  for (const a of input.activities) {
    const s = Date.parse(a.startAt)
    const e = a.endAt !== null ? Date.parse(a.endAt) : s + creditMs
    if (e > s) {
      activityIntervals.push({ start: s, end: e })
      const aDate = phtDateOf(a.startAt)
      const list = activityIntervalsByDate.get(aDate)
      if (list) list.push({ start: s, end: e })
      else activityIntervalsByDate.set(aDate, [{ start: s, end: e }])
    }
    // off-duty = the event touches no duty window (zero-length events are
    // treated as the instant [s, s+1ms) for the containment check)
    const evEnd = Math.max(e, s + 1)
    const offDuty = !rawDutyIntervals.some((d) => Math.max(d.start, s) < Math.min(d.end, evEnd))
    if (!inPeriod(phtDateOf(a.startAt))) continue
    spans.push({
      bucket: a.bucket,
      kind: a.kind,
      startAt: a.startAt,
      endAt: new Date(Math.max(e, s)).toISOString(),
      mins: Math.max(0, Math.round((e - s) / MIN_MS)),
      offDuty,
    })
  }
  const activityUnion = unionIntervals(activityIntervals)

  // --- assemble duties (in-period only) ------------------------------------
  const thresholdMins = Math.round(settings.regularDutyHours * 60)
  const duties: Duty[] = []
  for (const p of pairs) {
    const workDate = phtDateOf(p.start.iso)
    if (!inPeriod(workDate)) continue
    const raw: Interval = { start: p.start.t, end: p.end.t }
    const coverupOverlapMins = totalMins(intersectIntervals([raw], coverupUnion))
    // guard duty precedes SA duty: the SA duty is the raw window MINUS
    // cover-up time; everything downstream (OT, active, idle) uses the net
    const effective = subtractIntervals([raw], coverupUnion)
    const durationMins = totalMins(effective)
    const regularMins = Math.min(durationMins, thresholdMins)
    const otMins = Math.max(0, durationMins - thresholdMins)
    const activeMins = totalMins(intersectIntervals(activityUnion, effective))
    let gaps = subtractIntervals(effective, activityUnion)
    if (settings.idleMinGapMins > 0) {
      gaps = gaps.filter((g) => Math.round((g.end - g.start) / MIN_MS) >= settings.idleMinGapMins)
    }
    const idleGaps = gaps.map((g) => ({
      startAt: new Date(g.start).toISOString(),
      endAt: new Date(g.end).toISOString(),
      mins: Math.round((g.end - g.start) / MIN_MS),
    }))
    const flags: DutyFlag[] = []
    if (coverupOverlapMins > 0) flags.push('coverup_overlap')
    if (dayOffDates.has(workDate)) flags.push('dayoff_conflict')
    duties.push({
      startAt: p.start.iso,
      endAt: p.end.iso,
      workDate,
      shift: p.start.shift,
      durationMins,
      regularMins,
      otMins,
      activeMins,
      idleMins: idleGaps.reduce((s, g) => s + g.mins, 0),
      idleGaps,
      coverupOverlapMins,
      flags,
    })
  }

  // --- day-off work: rest-day logged activity folds into worked hours -------
  // Desk work on a declared day-off (manpower monitoring, DTR / data encoding)
  // is logged as Other Activities, which never open a sound-off duty. Count it
  // as regular worked time (OT only past the threshold), net of any sound-off
  // duty already paid that day and any cover-up window (guard duty precedes).
  const dutyIntervalsByDate = new Map<string, Interval[]>()
  for (const d of duties) {
    const arr = dutyIntervalsByDate.get(d.workDate) ?? []
    arr.push({ start: Date.parse(d.startAt), end: Date.parse(d.endAt) })
    dutyIntervalsByDate.set(d.workDate, arr)
  }
  for (const workDate of [...dayOffDates].sort()) {
    if (!inPeriod(workDate)) continue
    const acts = activityIntervalsByDate.get(workDate)
    if (!acts || acts.length === 0) continue
    const already = [...(dutyIntervalsByDate.get(workDate) ?? []), ...coverupUnion]
    const work = subtractIntervals(acts, already)
    const durationMins = totalMins(work)
    if (durationMins <= 0) continue
    const regularMins = Math.min(durationMins, thresholdMins)
    const otMins = Math.max(0, durationMins - thresholdMins)
    const startMs = Math.min(...work.map((w) => w.start))
    const endMs = Math.max(...work.map((w) => w.end))
    duties.push({
      startAt: new Date(startMs).toISOString(),
      endAt: new Date(endMs).toISOString(),
      workDate,
      shift: null,
      durationMins,
      regularMins,
      otMins,
      activeMins: durationMins, // all rest-day work is logged activity → active
      idleMins: 0,
      idleGaps: [],
      coverupOverlapMins: 0,
      flags: ['dayoff_work'],
    })
  }

  const openDuties = openAll.filter((o) => inPeriod(o.workDate))
  const pairableOpenIdx = pairableOpen ? openDuties.indexOf(pairableOpen) : -1
  const dayOffs: DayOff[] = [...dayOffDates].filter(inPeriod).sort().map((workDate) => ({ workDate }))

  // --- totals ---------------------------------------------------------------
  const bucketMins = { mcdo: 0, operation: 0, admin: 0 }
  for (const sp of spans) bucketMins[sp.bucket] += sp.mins
  const sum = (f: (d: Duty) => number) => duties.reduce((s, d) => s + f(d), 0)
  const totals: LedgerTotals = {
    workedMins: sum((d) => d.durationMins),
    regularMins: sum((d) => d.regularMins),
    otMins: sum((d) => d.otMins),
    activeMins: sum((d) => d.activeMins),
    idleMins: sum((d) => d.idleMins),
    bucketMins,
    dayOffCount: dayOffs.length,
    coverupCount: coverUps.length,
    coverupMins: coverUps.reduce((s, c) => s + Math.round(c.hours * 60), 0),
    openDutyCount: openDuties.length,
    dayOffWorkMins: duties
      .filter((d) => dayOffDates.has(d.workDate))
      .reduce((s, d) => s + d.durationMins, 0),
  }

  return { duties, openDuties, pairableOpenIdx, dayOffs, coverUps, activities: spans, totals }
}
