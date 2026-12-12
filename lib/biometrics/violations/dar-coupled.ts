// lib/biometrics/violations/dar-coupled.ts
//
// Crosscheck: the 8 DAR-coupled biometric violation detectors. Pure functions —
// they consume DerivedEvent scan-events + eligible (submitted/amended + signed) DAR
// rows and emit DetectedViolation[]. No DB access. PHT (UTC+8) throughout.
import type { DerivedEvent } from '@/lib/biometrics/types'
import { eachDayPHT } from '@/lib/datetime/pht'
import type { DetectedViolation as _DetectedViolation } from './dar-blind'

// Re-export with a wider violationType so the 8 coupled violation type literals
// are accepted without modifying dar-blind.ts (which owns the 3 dar-blind types).
export type DetectedViolation = Omit<_DetectedViolation, 'violationType'> & { violationType: string }

export type Shift = 'DS' | 'NS'

/** Eligible, supervisor-signed DAR row (one per post). guard_id is non-null for
 *  the guard-keyed detectors (the orchestrator filters out null-guard rows). */
export type DarRow = {
  id: string
  guard_id: string
  work_date: string         // YYYY-MM-DD
  shift: Shift
  time_in: string | null    // ISO
  time_out: string | null   // ISO
  status_code: string
  unmanned_reason?: string | null
}

export type ReliefCoverageRow = {
  dar_entry_id: string
  relief_guard_id: string
  relief_expected_at: string | null  // ISO
  relief_arrived_at: string          // ISO
  source_detachment_id: string | null
}

export type DetachmentShiftTimes = {
  duty_ds_start: string | null
  duty_ds_end: string | null
  duty_ns_start: string | null
  duty_ns_end: string | null
}

/** Build a UTC Date for an HH:MM clock time on a PHT calendar date. PHT = UTC+8. */
export function phtAt(dateYmd: string, hhmm: string): Date {
  const [y, mo, d] = dateYmd.split('-').map(Number)
  const [h, mi] = hhmm.split(':').map(Number)
  return new Date(Date.UTC(y, mo - 1, d, h - 8, mi, 0))
}

function shiftLengthHours(start: string | null, end: string | null): number | null {
  if (!start || !end) return null
  const [sh, sm] = start.split(':').map(Number)
  const [eh, em] = end.split(':').map(Number)
  let mins = (eh * 60 + em) - (sh * 60 + sm)
  if (mins <= 0) mins += 24 * 60 // crosses midnight (NS)
  return mins / 60
}

/** Per-detachment prescribed hours; falls back to 12/12 when unconfigured. */
export function prescribedHoursFor(d: DetachmentShiftTimes): { DS: number; NS: number } {
  return {
    DS: shiftLengthHours(d.duty_ds_start, d.duty_ds_end) ?? 12,
    NS: shiftLengthHours(d.duty_ns_start, d.duty_ns_end) ?? 12,
  }
}

/** Index DAR rows by `${guard_id}|${work_date}|${shift}` for O(1) match. */
export function indexDarByGuardKey(dar: DarRow[]): Map<string, DarRow> {
  const m = new Map<string, DarRow>()
  for (const r of dar) m.set(`${r.guard_id}|${r.work_date}|${r.shift}`, r)
  return m
}

// ---- detectTardiness --------------------------------------------------------

export type DetectTardinessOpts = {
  events: DerivedEvent[]
  dar: DarRow[]
  employeeIdByCode: Map<string, string>
  shiftTimes: DetachmentShiftTimes
  mountingCutoffMinutes: number
  darPresentStatusCodes: Set<string>
}

export function detectTardiness(o: DetectTardinessOpts): DetectedViolation[] {
  const darByKey = indexDarByGuardKey(o.dar)
  const out: DetectedViolation[] = []
  for (const e of o.events) {
    if (!e.inAt) continue
    const d = presentDarFor(e, darByKey, o.employeeIdByCode, o.darPresentStatusCodes)
    if (!d) continue
    const startHHMM = e.shift === 'DS' ? o.shiftTimes.duty_ds_start : o.shiftTimes.duty_ns_start
    if (!startHHMM) continue
    const shiftStart = phtAt(e.workDate, startHHMM)
    const cutoff = new Date(shiftStart.getTime() - o.mountingCutoffMinutes * 60_000)
    const arrived = e.inAt.getTime()
    if (arrived <= cutoff.getTime()) continue
    if (arrived < shiftStart.getTime()) {
      out.push({
        guardCode: e.guardCode, workDate: e.workDate, shift: e.shift,
        violationType: 'tardiness_mounting',
        violationData: { minutesLate: Math.round((arrived - cutoff.getTime()) / 60_000), scanInAt: e.inAt.toISOString(), mountingCutoffPHT: cutoff.toISOString(), shiftStartPHT: shiftStart.toISOString() },
        sourceEventCsvRows: e.sourceScanCsvRows,
      })
    } else {
      out.push({
        guardCode: e.guardCode, workDate: e.workDate, shift: e.shift,
        violationType: 'tardiness_duty',
        violationData: { minutesLate: Math.round((arrived - shiftStart.getTime()) / 60_000), scanInAt: e.inAt.toISOString(), shiftStartPHT: shiftStart.toISOString() },
        sourceEventCsvRows: e.sourceScanCsvRows,
      })
    }
  }
  return out
}

// ---- detectNoTimeIn / detectNoTimeOut / detectWrongIO / detectUndertime ------

type SimpleOpts = { events: DerivedEvent[]; dar: DarRow[]; employeeIdByCode: Map<string, string>; darPresentStatusCodes: Set<string> }

function presentDarFor(e: DerivedEvent, darByKey: Map<string, DarRow>, idByCode: Map<string, string>, present: Set<string>): DarRow | null {
  const empId = idByCode.get(e.guardCode)
  if (!empId) return null
  const d = darByKey.get(`${empId}|${e.workDate}|${e.shift}`)
  if (!d || !present.has(d.status_code)) return null
  return d
}

export function detectNoTimeIn(o: SimpleOpts): DetectedViolation[] {
  const darByKey = indexDarByGuardKey(o.dar); const out: DetectedViolation[] = []
  for (const e of o.events) {
    if (e.inAt !== null || e.outAt === null) continue
    const d = presentDarFor(e, darByKey, o.employeeIdByCode, o.darPresentStatusCodes); if (!d) continue
    out.push({ guardCode: e.guardCode, workDate: e.workDate, shift: e.shift, violationType: 'no_time_in', violationData: { darTimeIn: d.time_in, scanOutAt: e.outAt.toISOString() }, sourceEventCsvRows: e.sourceScanCsvRows })
  }
  return out
}

export function detectNoTimeOut(o: SimpleOpts): DetectedViolation[] {
  const darByKey = indexDarByGuardKey(o.dar); const out: DetectedViolation[] = []
  for (const e of o.events) {
    if (e.outAt !== null || e.inAt === null) continue
    const d = presentDarFor(e, darByKey, o.employeeIdByCode, o.darPresentStatusCodes); if (!d) continue
    out.push({ guardCode: e.guardCode, workDate: e.workDate, shift: e.shift, violationType: 'no_time_out', violationData: { darTimeOut: d.time_out ?? null, scanInAt: e.inAt.toISOString() }, sourceEventCsvRows: e.sourceScanCsvRows })
  }
  return out
}

export function detectWrongIO(o: SimpleOpts): DetectedViolation[] {
  const darByKey = indexDarByGuardKey(o.dar); const out: DetectedViolation[] = []
  for (const e of o.events) {
    if (!e.inAt || !e.outAt) continue
    const d = presentDarFor(e, darByKey, o.employeeIdByCode, o.darPresentStatusCodes); if (!d) continue
    if (e.inAt.getTime() < e.outAt.getTime()) continue
    out.push({ guardCode: e.guardCode, workDate: e.workDate, shift: e.shift, violationType: 'wrong_io_setting', violationData: { scanInAt: e.inAt.toISOString(), scanOutAt: e.outAt.toISOString() }, sourceEventCsvRows: e.sourceScanCsvRows })
  }
  return out
}

export function detectUndertime(o: SimpleOpts & { prescribedHours: { DS: number; NS: number }; toleranceMinutes?: number }): DetectedViolation[] {
  const darByKey = indexDarByGuardKey(o.dar); const tol = (o.toleranceMinutes ?? 0) / 60; const out: DetectedViolation[] = []
  for (const e of o.events) {
    if (!e.inAt || !e.outAt) continue
    const d = presentDarFor(e, darByKey, o.employeeIdByCode, o.darPresentStatusCodes); if (!d) continue
    const hours = (e.outAt.getTime() - e.inAt.getTime()) / 3_600_000
    if (hours < 0) continue
    const prescribed = o.prescribedHours[e.shift]
    if (hours >= prescribed - tol) continue
    out.push({ guardCode: e.guardCode, workDate: e.workDate, shift: e.shift, violationType: 'undertime', violationData: { hoursRendered: Math.round(hours * 100) / 100, prescribed, shortfallHours: Math.round((prescribed - hours) * 100) / 100 }, sourceEventCsvRows: e.sourceScanCsvRows })
  }
  return out
}

// ---- detectReliefLateArrival ------------------------------------------------

export function detectReliefLateArrival(o: {
  reliefCoverages: ReliefCoverageRow[]
  darByEntryId: Map<string, DarRow & { detachment_id: string }>
  severelyLateThresholdMinutes: number
}): DetectedViolation[] {
  const out: DetectedViolation[] = []
  for (const rc of o.reliefCoverages) {
    const d = o.darByEntryId.get(rc.dar_entry_id)
    if (!d || !rc.relief_expected_at) continue
    const minutesLate = Math.round((new Date(rc.relief_arrived_at).getTime() - new Date(rc.relief_expected_at).getTime()) / 60_000)
    if (minutesLate <= o.severelyLateThresholdMinutes) continue
    out.push({
      guardCode: rc.relief_guard_id, // already employee-id-shaped; orchestrator handles id mapping
      workDate: d.work_date, shift: d.shift,
      violationType: 'relief_late_arrival',
      violationData: { minutesLate, reliefExpectedAt: rc.relief_expected_at, reliefArrivedAt: rc.relief_arrived_at, sourceDetachmentId: rc.source_detachment_id, threshold: o.severelyLateThresholdMinutes },
      sourceEventCsvRows: [],
    })
  }
  return out
}

// ---- detectEquitableDayOffViolation -----------------------------------------

export function detectEquitableDayOffViolation(o: {
  events: DerivedEvent[]
  rosterSnapshots: { snapshot_date: string; equitable_n: number }[]
  employeeIdByCode: Map<string, string>
  periodStart: string
  periodEnd: string
}): DetectedViolation[] {
  if (o.rosterSnapshots.length === 0) return []
  const latest = [...o.rosterSnapshots].sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date)).at(-1)!
  const expectedMin = latest.equitable_n
  if (expectedMin <= 0) return []
  const periodDays = eachDayPHT(o.periodStart, o.periodEnd).length
  const scannedByGuard = new Map<string, Set<string>>()
  for (const e of o.events) {
    if (!o.employeeIdByCode.has(e.guardCode)) continue
    if (!e.inAt && !e.outAt) continue
    // Only count dates that fall within the period — night-shift scans can be
    // assigned to the prior calendar day (workDate < periodStart), which would
    // inflate the scanned-day count and cause missed violations.
    if (e.workDate < o.periodStart || e.workDate > o.periodEnd) continue
    if (!scannedByGuard.has(e.guardCode)) scannedByGuard.set(e.guardCode, new Set())
    scannedByGuard.get(e.guardCode)!.add(e.workDate)
  }
  const out: DetectedViolation[] = []
  for (const [guardCode, scannedDates] of scannedByGuard) {
    const dayOffsTaken = periodDays - scannedDates.size
    if (dayOffsTaken >= expectedMin) continue
    out.push({ guardCode, workDate: o.periodStart, shift: 'DS', violationType: 'equitable_day_off_violation', violationData: { dayOffsTaken, expectedMin, periodDays }, sourceEventCsvRows: [] })
  }
  return out
}
