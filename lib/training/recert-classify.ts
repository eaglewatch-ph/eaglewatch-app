// lib/training/recert-classify.ts
// PURE per-row refresher classifier: the cohort filters (terminal status, audience), the cadence resolution and the
// due-date / state math for ONE current, completed training cycle. loadRefresherDueRows (Analytics tab, Refreshers lens,
// snapshots) calls it, and the shared fixture test (recert-kpis-parity.test.ts) pins it against the SQL function behind the
// dashboard Recert card (public.training_recert_kpis), so the headline (SQL) and the trend (JS) cannot silently diverge.
import { effectiveDueAt, recertState } from '@/lib/training/recert'
import type { CadenceContext } from '@/lib/training/cadence-context'
import type { CadenceSource } from '@/lib/training/cadence'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { matchesAudience, type TrainingAudience } from '@/lib/training/dashboard-state'
import type { RecertState } from '@/types/training'

const TERMINAL = new Set<string>(EMPLOYEE_INACTIVE_STATUSES as readonly string[])

export interface RecertClassifyInput {
  employee_id: string
  module_id: string
  curriculum_id: string
  completed_at: string
  employees: { status?: string | null } | null
  training_modules: { refresher_interval_value?: number | null; refresher_interval_unit?: 'months' | 'days' | null } | null
}

export interface RecertClassified {
  dueAt: string
  recertState: RecertState
  cadenceSource: CadenceSource
}

/** Null = the row is outside the cohort or has no recurrence (dropped from every refresher surface). */
export function classifyRecertRow(
  r: RecertClassifyInput,
  ctx: CadenceContext,
  now: number,
  dueSoonDays: number,
  audience: TrainingAudience,
): RecertClassified | null {
  const emp = r.employees
  const mod = r.training_modules
  if (!emp || !mod) return null
  if (emp.status && TERMINAL.has(emp.status)) return null
  // Same cohort split as the onboarding lens: head-office training-only records are reported apart from the guard
  // workforce, so an admin's expiring certificate is never counted in guard compliance.
  if (!matchesAudience(emp.status ?? 'unknown', audience)) return null
  const cadence = ctx.cadenceFor(r.employee_id, r.curriculum_id, r.module_id, {
    value: mod.refresher_interval_value ?? null,
    unit: mod.refresher_interval_unit ?? null,
  })
  if (!cadence.value || !cadence.unit) return null
  const dueAt = effectiveDueAt(r.completed_at, cadence.value, cadence.unit)
  return { dueAt, recertState: recertState(dueAt, now, dueSoonDays), cadenceSource: cadence.source }
}
