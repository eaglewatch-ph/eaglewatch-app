// Pure, EDGE-SAFE. Counts how a *proposed* cadence would land on a cohort's live completions.
// A guard is counted once per state, at their WORST state (overdue beats due_soon).
import type { CadenceUnit } from './cadence'
import { effectiveDueAt, recertState, DUE_SOON_DAYS } from './recert'

export interface CohortCompletion {
  employeeId: string
  completedAt: string // ISO timestamp of the live completion
}

export interface CadenceImpact {
  affectedGuards: number
  dueNow: number
  overdueNow: number
}

/** proposed === null means a 'never' override (no recurrence): guards are affected but never due. */
export function summarizeCadenceImpact(
  completions: CohortCompletion[],
  proposed: { value: number; unit: CadenceUnit } | null,
  now: number,
  dueSoonDays: number = DUE_SOON_DAYS,
): CadenceImpact {
  const guards = new Set<string>()
  const dueGuards = new Set<string>()
  const overdueGuards = new Set<string>()
  for (const c of completions) {
    guards.add(c.employeeId)
    if (!proposed) continue
    const dueAt = effectiveDueAt(c.completedAt, proposed.value, proposed.unit)
    const state = recertState(dueAt, now, dueSoonDays)
    if (state === 'overdue') overdueGuards.add(c.employeeId)
    else if (state === 'due_soon') dueGuards.add(c.employeeId)
  }
  // A guard overdue on any module should not also be counted in dueNow.
  for (const g of overdueGuards) dueGuards.delete(g)
  return { affectedGuards: guards.size, dueNow: dueGuards.size, overdueNow: overdueGuards.size }
}
