// lib/biometrics/reconcile-dar.ts
//
// Crosscheck orchestrator (pure). reconcileDAR runs the 8 DAR-coupled detectors
// over ALREADY-ELIGIBLE inputs (the server wrapper filters DAR to submitted/amended +
// signed + non-null guard before calling this). planReconcileMerge is the I1 diff that
// decides insert/update/obsolete against existing live rows — never delete.
import type { DerivedEvent } from '@/lib/biometrics/types'
import {
  // widened violation type (violationType: string) — the orchestrator spans all 8 coupled types, beyond dar-blind's narrow union.
  type CoupledDetectedViolation,
  type DarRow, type ReliefCoverageRow, type DetachmentShiftTimes,
  detectTardiness, detectNoTimeIn, detectNoTimeOut, detectWrongIO,
  detectUndertime, detectReliefLateArrival, detectEquitableDayOffViolation,
} from '@/lib/biometrics/violations'

/** The 8 DAR-coupled violation types Crosscheck produces. */
export const COUPLED_VIOLATION_TYPES = [
  'tardiness_mounting', 'tardiness_duty', 'no_time_in', 'no_time_out',
  'wrong_io_setting', 'undertime', 'relief_late_arrival', 'equitable_day_off_violation',
] as const
/** The 3 DAR-blind violation types produced at import time. */
export const BLIND_VIOLATION_TYPES = ['successive_do', 'workday_pattern', 'excessive_io'] as const

export type ReconcileInput = {
  events: DerivedEvent[]
  dar: DarRow[]
  reliefCoverages: ReliefCoverageRow[]
  darByEntryId: Map<string, DarRow & { detachment_id: string }>
  rosterSnapshots: { snapshot_date: string; equitable_n: number }[]
  employeeIdByCode: Map<string, string>
  shiftTimes: DetachmentShiftTimes
  prescribedHours: { DS: number; NS: number }
  mountingCutoffMinutes: number
  reliefThresholdMinutes: number
  darPresentStatusCodes: Set<string>
  periodStart: string
  periodEnd: string
}

export function reconcileDAR(i: ReconcileInput): CoupledDetectedViolation[] {
  const base = {
    events: i.events,
    dar: i.dar,
    employeeIdByCode: i.employeeIdByCode,
    darPresentStatusCodes: i.darPresentStatusCodes,
  }
  return [
    ...detectTardiness({ ...base, shiftTimes: i.shiftTimes, mountingCutoffMinutes: i.mountingCutoffMinutes }),
    ...detectNoTimeIn(base),
    ...detectNoTimeOut(base),
    ...detectWrongIO(base),
    ...detectUndertime({ ...base, prescribedHours: i.prescribedHours }),
    ...detectReliefLateArrival({
      reliefCoverages: i.reliefCoverages,
      darByEntryId: i.darByEntryId,
      severelyLateThresholdMinutes: i.reliefThresholdMinutes,
    }),
    ...detectEquitableDayOffViolation({
      events: i.events,
      rosterSnapshots: i.rosterSnapshots,
      employeeIdByCode: i.employeeIdByCode,
      periodStart: i.periodStart,
      periodEnd: i.periodEnd,
    }),
  ]
}

// ---- I1 merge planning -------------------------------------------------------

export type ComputedRow = {
  detachment_id: string
  guard_id: string
  work_date: string
  shift: 'DS' | 'NS'
  violation_type: string
  violation_data: Record<string, unknown>
  source_event_id: string | null
}

export type ExistingLiveRow = {
  id: string
  detachment_id: string
  guard_id: string
  work_date: string
  shift: 'DS' | 'NS'
  violation_type: string
  status: string
}

export type MergePlan = {
  inserts: ComputedRow[]
  updates: { id: string; violation_data: Record<string, unknown>; source_event_id: string | null }[]
  obsoletes: string[] // ids to set status='auto_resolved'
}

export function naturalKey(r: {
  detachment_id: string
  guard_id: string
  work_date: string
  shift: string
  violation_type: string
}): string {
  return `${r.detachment_id}|${r.guard_id}|${r.work_date}|${r.shift}|${r.violation_type}`
}

/** Dispositions that mean "an admin already acted" — never auto-resolve these,
 *  even if the discrepancy is no longer computed (preserve the audit trail). */
const DISPOSITIONED = new Set(['acknowledged', 'exempt', 'escalated', 'resolved'])

// IMPORTANT: `existingLive` MUST be pre-scoped to the SAME violation-type family as `computed`.
// The obsolete-sweep marks any existingLive row absent from `computed` as auto_resolved — so passing
// rows of a different family (e.g. DAR-blind rows when reconciling DAR-coupled) would wrongly retire them.
export function planReconcileMerge(args: {
  computed: ComputedRow[]
  existingLive: ExistingLiveRow[]
}): MergePlan {
  // self-defend: auto_resolved rows are history, never re-touched
  const existingLive = args.existingLive.filter((r) => r.status !== 'auto_resolved')

  const existingByKey = new Map(existingLive.map((r) => [naturalKey(r), r]))
  const computedKeys = new Set(args.computed.map(naturalKey))

  const inserts: ComputedRow[] = []
  const updates: MergePlan['updates'] = []

  for (const c of args.computed) {
    const e = existingByKey.get(naturalKey(c))
    if (!e) {
      inserts.push(c)
    } else {
      updates.push({ id: e.id, violation_data: c.violation_data, source_event_id: c.source_event_id })
    }
  }

  const obsoletes: string[] = []
  for (const e of existingLive) {
    if (computedKeys.has(naturalKey(e))) continue
    if (DISPOSITIONED.has(e.status)) continue // preserve admin disposition
    obsoletes.push(e.id) // only un-dispositioned 'pending' rows get auto_resolved
  }

  return { inserts, updates, obsoletes }
}
