// lib/training/dashboard-state.ts
import { EMPLOYEE_TRAINING_ONLY_STATUSES } from '@/lib/employee-statuses'
import type { MetricCardSpec } from '@/components/admin/queue-page/types'

export type TrainingState = 'on_track' | 'due_soon' | 'overdue' | 'complete'

/** The two cohorts the training dashboard reports on. Disjoint by construction. */
export type TrainingAudience = 'guards' | 'office'

const TRAINING_ONLY = new Set<string>(EMPLOYEE_TRAINING_ONLY_STATUSES)

/**
 * PURE: does an enrollment row belong to the requested cohort?
 *
 * The operational guard workforce and the head-office training-only records
 * (`office_staff`) are disjoint and must never be mixed. Admins take ALL
 * trainings, so each office record carries a row for every active curriculum —
 * including client tracks they will never work a shift at, which sit permanently
 * incomplete. Counted alongside guards they inflate the cohort size, depress the
 * completion rate and read as overdue guards; hence the Office staff lens.
 *
 * Total partition: every status resolves to exactly one audience, so no row can
 * be dropped by both lenses or shown by both.
 */
export function matchesAudience(employeeStatus: string, audience: TrainingAudience): boolean {
  return TRAINING_ONLY.has(employeeStatus) === (audience === 'office')
}

export interface DeriveStateArgs {
  enrollmentStatus: string
  requiredComplete: boolean
  assignedAt: string
  lastActivityAt: string | null
  now: Date
  softDeadlineDays: number
  stuckThresholdDays: number
}

const days = (from: string, to: Date) => (to.getTime() - new Date(from).getTime()) / 86400_000

/**
 * Whole days since the guard last did anything on this enrollment, falling back
 * to the assignment date when they have never started — the "Days stuck"
 * column. Returns null for a finished enrollment (a completed guard isn't
 * stuck; a number there would sort them alongside real stragglers).
 *
 * This is the SAME quantity `deriveTrainingState` thresholds against
 * `stuckThresholdDays`, exposed so the column and the Overdue pill it explains
 * can't drift apart. Computed server-side off the loader's `now` so the value
 * is hydration-stable (a client-side Date.now() would differ between SSR and
 * the browser → React #418).
 */
export function daysStuck(a: {
  enrollmentStatus: string
  requiredComplete: boolean
  assignedAt: string
  lastActivityAt: string | null
  now: Date
}): number | null {
  if (a.enrollmentStatus === 'complete' || a.requiredComplete) return null
  const d = days(a.lastActivityAt ?? a.assignedAt, a.now)
  return Number.isFinite(d) ? Math.max(0, Math.floor(d)) : null
}

export function deriveTrainingState(a: DeriveStateArgs): TrainingState {
  if (a.enrollmentStatus === 'complete' || a.requiredComplete) return 'complete'
  const sinceAssigned = days(a.assignedAt, a.now)
  const sinceActivity = days(a.lastActivityAt ?? a.assignedAt, a.now)
  if (sinceAssigned >= a.softDeadlineDays || sinceActivity >= a.stuckThresholdDays) return 'overdue'
  if (sinceAssigned >= a.softDeadlineDays - 3) return 'due_soon'
  return 'on_track'
}

export interface MetricRowInput {
  employeeId: string
  state: TrainingState
  enrollmentStatus: string
  completedAt: string | null
  overallPct: number
}

/** Label for the cohort-size card. The Office staff lens counts head-office
 *  accounts, which are not "in onboarding" in any meaningful sense — they hold a
 *  row for every active curriculum because admins take all trainings. */
export function cohortLabel(audience: TrainingAudience): string {
  return audience === 'office' ? 'Office accounts' : 'In onboarding'
}

export function buildTrainingDashboardMetrics(
  rows: MetricRowInput[],
  now: Date,
  audience: TrainingAudience = 'guards',
): MetricCardSpec[] {
  const total = rows.length
  // One row per enrollment: the cohort tile counts people. When the two differ, the tiles that count enrollments say so.
  const people = new Set(rows.map((r) => r.employeeId)).size
  const unit = total > people ? { hint: 'enrollments' } : {}
  const inProgress = rows.filter((r) => r.enrollmentStatus !== 'complete').length
  const completed30d = rows.filter(
    (r) => r.completedAt && (now.getTime() - new Date(r.completedAt).getTime()) / 86400_000 <= 30,
  ).length
  const overdue = rows.filter((r) => r.state === 'overdue').length
  const completedAll = rows.filter((r) => r.enrollmentStatus === 'complete').length
  const passRate = total === 0 ? 0 : Math.round((completedAll / total) * 100)
  // Tones carry the onboarding identity: indigo = the active cohort + rate,
  // emerald = achievement (recently completed), red = needs attention. Icons
  // are attached client-side (this helper stays pure / JSX-free).
  return [
    { label: cohortLabel(audience), value: people, tone: 'indigo', ...(total > people ? { hint: `${total} enrollments` } : {}) },
    { label: 'In progress', value: inProgress, tone: 'neutral', ...unit },
    { label: 'Completed (30d)', value: completed30d, tone: 'emerald', ...unit },
    { label: 'Completion rate', value: `${passRate}%`, tone: 'indigo', hint: `${completedAll}/${total} complete` },
    { label: 'Stuck / overdue', value: overdue, tone: overdue > 0 ? 'red' : 'neutral', ...unit },
  ]
}
