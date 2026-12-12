// lib/training/recert-summary.ts
// PURE, edge-safe recert SUMMARY helpers shared by the admin refresher lens,
// the refresher-due anomaly, and the employee-profile recert chip. NO `server-only`,
// no node/next imports — mirrors lib/training/recert.ts so tests + the anomaly rule
// can import it without dragging the admin client into the bundle.
import type { RecertState, GuardCertificationRow, RecertSource } from '@/types/training'
import { effectiveDueAt, recertState, latestTimestamp, DUE_SOON_DAYS } from '@/lib/training/recert'

/** One current, completed cycle for a (guard, module). interval null = non-recurring. */
export interface RecertCycleInput {
  completedAt: string
  intervalValue: number | null
  intervalUnit: 'months' | 'days' | null
}

export interface EmployeeRecertSummary {
  /** Latest completion across ALL current completed cycles (recurring or not). */
  latestCertAt: string | null
  /** Worst recert state across the guard's RECURRING modules. 'none' when none recur. */
  worstState: RecertState
  overdueCount: number
  dueSoonCount: number
  recurringTotal: number
}

const STATE_RANK: Record<RecertState, number> = { none: 0, up_to_date: 1, due_soon: 2, overdue: 3 }

/** Summarize a guard's current completed cycles for the profile chip. */
export function summarizeRecert(rows: RecertCycleInput[], now: number, dueSoonDays: number = DUE_SOON_DAYS): EmployeeRecertSummary {
  const latestCertAt = latestTimestamp(rows.map((r) => r.completedAt))
  let worstState: RecertState = 'none'
  let overdueCount = 0
  let dueSoonCount = 0
  let recurringTotal = 0
  for (const r of rows) {
    if (!r.intervalValue || !r.intervalUnit) continue
    recurringTotal++
    const state = recertState(effectiveDueAt(r.completedAt, r.intervalValue, r.intervalUnit), now, dueSoonDays)
    if (state === 'overdue') overdueCount++
    else if (state === 'due_soon') dueSoonCount++
    if (STATE_RANK[state] > STATE_RANK[worstState]) worstState = state
  }
  return { latestCertAt, worstState, overdueCount, dueSoonCount, recurringTotal }
}

/** One guard with ≥1 overdue recurring module — for the anomaly card + drill list. */
export interface OverdueGuardSummary {
  employeeId: string
  fullName: string
  detachmentId: string | null
  overdueModules: number
  oldestDueAt: string
}

export interface OverdueRowInput {
  employeeId: string
  fullName: string
  detachmentId: string | null
  completedAt: string
  intervalValue: number | null
  intervalUnit: 'months' | 'days' | null
}

/** Group rows by guard, keeping only those with ≥1 OVERDUE recurring module.
 *  oldestDueAt = the earliest due date among that guard's overdue modules. */
export function overdueGuardSummaries(rows: OverdueRowInput[], now: number): OverdueGuardSummary[] {
  const byGuard = new Map<string, OverdueGuardSummary>()
  for (const r of rows) {
    if (!r.intervalValue || !r.intervalUnit) continue
    const dueAt = effectiveDueAt(r.completedAt, r.intervalValue, r.intervalUnit)
    if (recertState(dueAt, now) !== 'overdue') continue
    const existing = byGuard.get(r.employeeId)
    if (existing) {
      existing.overdueModules++
      if (dueAt < existing.oldestDueAt) existing.oldestDueAt = dueAt
    } else {
      byGuard.set(r.employeeId, {
        employeeId: r.employeeId, fullName: r.fullName, detachmentId: r.detachmentId,
        overdueModules: 1, oldestDueAt: dueAt,
      })
    }
  }
  return Array.from(byGuard.values())
}

/** One current, completed (guard, module) cycle for the profile certifications
 *  mini-section. interval null = non-recurring (no due date / state 'none'). */
export interface CertificationInput {
  moduleId: string
  moduleTitle: string
  cycle: number
  source: RecertSource
  completedAt: string
  intervalValue: number | null
  intervalUnit: 'months' | 'days' | null
}

const CERT_STATE_ORDER: Record<RecertState, number> = { overdue: 0, due_soon: 1, up_to_date: 2, none: 3 }

/** Map current completed cycles to GuardCertificationRow[], computing the due
 *  date + recert state, sorted by urgency (overdue first) then module title.
 *  Pure — used by the admin profile reader (lib/training/recert-admin.ts). */
export function summarizeCertifications(inputs: CertificationInput[], now: number, dueSoonDays: number = DUE_SOON_DAYS): GuardCertificationRow[] {
  const rows: GuardCertificationRow[] = inputs.map((c) => {
    const dueAt =
      c.intervalValue && c.intervalUnit ? effectiveDueAt(c.completedAt, c.intervalValue, c.intervalUnit) : null
    return {
      moduleId: c.moduleId,
      moduleTitle: c.moduleTitle,
      cycle: c.cycle,
      source: c.source,
      completedAt: c.completedAt,
      dueAt,
      recertState: recertState(dueAt, now, dueSoonDays),
    }
  })
  rows.sort(
    (a, b) =>
      CERT_STATE_ORDER[a.recertState] - CERT_STATE_ORDER[b.recertState] ||
      a.moduleTitle.localeCompare(b.moduleTitle),
  )
  return rows
}

/** Badge state for the Expiring-Files per-row guard chip. 'up_to_date' collapses to 'none'
 *  because no badge is shown when the guard is current — callers only render on overdue/due_soon. */
export type RecertBadge = 'overdue' | 'due_soon' | 'none'

/** One completed cycle tagged with the guard it belongs to — feeds recertBadgesFor. */
export interface RecertBadgeRow extends RecertCycleInput { employeeId: string }

/** Map a flat list of completed cycles (each tagged with employeeId) to each guard's WORST
 *  badge state. 'up_to_date' and 'none' both collapse to 'none' (no badge shown). Every
 *  employeeId that appears in the input is guaranteed to be present in the output (a guard
 *  with only non-recurring or up-to-date cycles maps to 'none'). Guards absent from the
 *  input are not keyed. Pure + edge-safe — no server-only deps. */
export function recertBadgesFor(rows: RecertBadgeRow[], now: number, dueSoonDays: number = DUE_SOON_DAYS): Record<string, RecertBadge> {
  // Group rows by guard first so every input id maps to a result key (the empty-group
  // path through summarizeRecert returns worstState 'none', which is handled below).
  const byGuard = new Map<string, RecertCycleInput[]>()
  for (const r of rows) {
    let group = byGuard.get(r.employeeId)
    if (!group) { group = []; byGuard.set(r.employeeId, group) }
    group.push({ completedAt: r.completedAt, intervalValue: r.intervalValue, intervalUnit: r.intervalUnit })
  }
  const result: Record<string, RecertBadge> = {}
  for (const [employeeId, cycles] of byGuard) {
    const { worstState } = summarizeRecert(cycles, now, dueSoonDays)
    result[employeeId] =
      worstState === 'overdue' ? 'overdue' :
      worstState === 'due_soon' ? 'due_soon' :
      'none'
  }
  return result
}

/** Distinct-guard recert counts for the Expiring-Files cross-link stat.
 *  Mirrors buildRefresherMetrics' KPI definition exactly (a guard overdue on
 *  N modules counts once; a guard can appear in BOTH buckets). Accepts any row
 *  carrying employeeId + recertState — RefresherDueRow structurally satisfies it,
 *  so this stays pure (no server-only RefresherDueRow import). */
export interface RecertDueCounts {
  overdue: number
  dueSoon: number
}

export function summarizeRecertDue(
  rows: { employeeId: string; recertState: RecertState }[],
): RecertDueCounts {
  const overdue = new Set(rows.filter((r) => r.recertState === 'overdue').map((r) => r.employeeId))
  const dueSoon = new Set(rows.filter((r) => r.recertState === 'due_soon').map((r) => r.employeeId))
  return { overdue: overdue.size, dueSoon: dueSoon.size }
}
