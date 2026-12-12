// lib/dashboard/anomalies/rules/episode-missing-date.ts
//
// Fix 6a of docs/superpowers/specs/2026-07-27-episode-date-integrity-design.md.
//
// Makes the employment-episode date-integrity class SELF-REPORT. Two live
// defects hid for months behind a diagnostic that read "854 undated closed
// episodes" — a number dominated by rows that are supposed to look like that,
// which is exactly why nobody could see the ~1 row that was genuinely wrong.
//
// An episode is flagged when it is:
//   • CLOSED (a real terminal exit reason) but carries no exit date, or
//   • OPEN (no exit reason) with no start date, while the employee record DOES
//     know their start date.
//
// Two scoping decisions that are load-bearing:
//
// 1. `source = 'legacy_array'` NEVER fires. Those 862 rows are prior-guard-code
//    markers — a guard's old code from before the episodes system — and they
//    are deliberately dateless (spec §1.3). `previous_guard_codes` is rebuilt
//    from them by a trigger, so they must never be "repaired". Including them
//    is what made the original diagnostic useless.
//
// 2. The open-episode branch requires `employees.start_date IS NOT NULL`. It
//    flags a DIVERGENCE — the employee record knows the hire date and the
//    episode does not — which is precisely the Fix 1 defect (17 guards shown
//    "0.0 years" while the same page printed their hire date), and which the new
//    `tr_episode_backfill_start` trigger now prevents. An episode with no start
//    AND an employee with no start is not an inconsistency, it is an unknown:
//    on prod that set is 20 seeded TEST fixtures plus one `new_guard` who has
//    not started yet, and flagging them would park this card at a permanent,
//    unclearable ~21. (Deviates from the spec's literal predicate to honour the
//    spec's stated intent: "post-fix the rule reads 0; it lights up only on
//    regression." The "hire date missing entirely" half now has a home: the
//    `hire_date` field on the profile-completeness rule, alongside
//    gender/contact/birth_date.)
//
// Population is ALL employee types, not just guards — deliberately wider than
// v_guard_experience_days. The one genuinely-broken row this class had was a
// SUPERVISOR's resignation, and being guard-scoped is exactly why
// every existing surface missed it.

import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { TERMINAL_EXIT_REASONS, exitReasonLabel } from '@/lib/experience/constants'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'

const KEY = 'episode-missing-date'
const LABEL = 'Employment episodes missing a date'
const DRILL = '/dashboard/admin/anomalies/episode-missing-date'
const CLASSIFICATION = 'hr' as const

/** The prior-guard-code marker source. Dateless BY DESIGN — never flag it. */
export const PRIOR_CODE_SOURCE = 'legacy_array'

export type EpisodeDateRow = {
  id: string
  employee_id: string | null
  source: string | null
  exit_reason: string | null
  start_date: string | null
  end_date: string | null
  /** The employee's own hire date — the second half of the divergence test. */
  employee_start_date: string | null
}

export type MissingDateKind = 'missing_exit_date' | 'missing_start_date'

/**
 * Pure predicate. Returns which date is missing, or null when the row is fine.
 * Kept free of Supabase so the rule can be asserted without a database.
 */
export function missingDateKind(row: EpisodeDateRow): MissingDateKind | null {
  // Prior-code markers are dateless by design (spec §1.3).
  if (row.source === PRIOR_CODE_SOURCE) return null

  // A closed stint with no exit date: invisible to attrition, the Experience
  // trend and exited-milestone reconstruction, all of which require end_date.
  if (row.exit_reason != null && TERMINAL_EXIT_REASONS.includes(row.exit_reason) && row.end_date == null) {
    return 'missing_exit_date'
  }

  // An open stint whose start the employee record already knows.
  if (row.exit_reason == null && row.start_date == null && row.employee_start_date != null) {
    return 'missing_start_date'
  }

  return null
}

export const KIND_LABELS: Record<MissingDateKind, string> = {
  missing_exit_date: 'Closed with no exit date',
  missing_start_date: 'Open with no start date',
}

const EMPTY_OK: AnomalyResult = {
  key: KEY, label: LABEL, classification: CLASSIFICATION,
  count: 0, severity: 'ok', items: [], drillHref: DRILL,
}

type Raw = {
  id: string
  employee_id: string | null
  source: string | null
  exit_reason: string | null
  start_date: string | null
  end_date: string | null
  employees: {
    full_name: string | null
    guard_code: string | null
    status: string | null
    employee_type: string | null
    start_date: string | null
  } | null
}

export const episodeMissingDateRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let rows: Raw[]
    try {
      // Narrow server-side to the two candidate shapes so the client filter only
      // ever sees a handful of rows; missingDateKind() is still the authority.
      rows = await fetchAllRows<Raw>(() => (supabase as any)
        .from('employee_employment_episodes')
        .select('id, employee_id, source, exit_reason, start_date, end_date, employees:employee_id(full_name, guard_code, status, employee_type, start_date)')
        .neq('source', PRIOR_CODE_SOURCE)
        .or('and(exit_reason.not.is.null,end_date.is.null),and(exit_reason.is.null,start_date.is.null)'))
    } catch {
      return { ...EMPTY_OK, unavailable: true }
    }

    const items: AnomalyItem[] = []
    for (const r of rows) {
      const kind = missingDateKind({
        id: r.id,
        employee_id: r.employee_id,
        source: r.source,
        exit_reason: r.exit_reason,
        start_date: r.start_date,
        end_date: r.end_date,
        employee_start_date: r.employees?.start_date ?? null,
      })
      if (!kind) continue

      const emp = r.employees
      const code = emp?.guard_code ? `${emp.guard_code} · ` : ''
      const statusLabel = emp?.status
        ? (STATUS_LABELS[emp.status as EmployeeStatus] ?? emp.status)
        : '—'
      const reason = r.exit_reason ? ` · ${exitReasonLabel(r.exit_reason)}` : ''
      items.push({
        id: r.id,
        name: emp?.full_name || '(no name)',
        // Straight to the profile — the employment timeline tab is where an
        // admin corrects the episode's dates.
        href: r.employee_id
          ? `/dashboard/admin/human-resources/employees/${r.employee_id}`
          : '/dashboard/admin/human-resources/employees',
        subText: `${code}${statusLabel}${reason} · ${KIND_LABELS[kind]} · ${r.source ?? 'unknown source'}`,
        severity: 'warn',
      })
    }

    const count = items.length
    if (count === 0) return EMPTY_OK

    return {
      key: KEY, label: LABEL, classification: CLASSIFICATION,
      count,
      severity: 'warn',
      items,
      drillHref: DRILL,
      subtitle: 'Fix the dates on the employee profile timeline',
    }
  },
}
