import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { createAdminClient } from '@/lib/supabase/admin'

// Machine field code (from v_employee_profile_completeness.missing) -> label.
//
// `hire_date` is deliberately the home for "employees.start_date is empty".
// The `episode-missing-date` anomaly (PR #751) does NOT flag it: that rule only
// fires when the EPISODE has no start date while the EMPLOYEE record does — a
// divergence, and a regression signal that has to read 0. When both are empty
// the hire date is merely unknown, which is a profile gap like any other.
//
// The view also excludes TEST* seeded fixtures (19 of its 25 rows were demo
// data). Same cohort and same predicate as isFixtureGuardCode() in
// lib/employees/document-compliance-scope.ts — see PR #750.
export const PROFILE_FIELD_LABELS: Record<string, string> = {
  gender: 'Gender',
  contact: 'Contact number',
  birth_date: 'Birth date',
  hire_date: 'Hire date',
}

/** Build the human-readable detail line listing the missing fields. */
export function summarizeMissing(missing: string[] | null | undefined): string {
  return (missing ?? []).map((m) => PROFILE_FIELD_LABELS[m] ?? m).join(' · ')
}

const KEY = 'profile-completeness'
const LABEL = 'Profile completeness'
const DRILL = '/dashboard/admin/anomalies/profile-completeness'
const CLASSIFICATION = 'operations' as const

type CompletenessRow = {
  id: string
  full_name: string | null
  guard_code: string | null
  missing: string[] | null
}

export const profileCompletenessRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute(): Promise<AnomalyResult> {
    // Read as the SERVICE ROLE, not the caller. This view is security_invoker
    // and computes `missing` from gender, contact_number and birth_date — three
    // columns the employees column grant closes to every signed-in user — so an
    // invoker read 42501s, and the catch below would have rendered that as
    // "no anomalies today" rather than as an error. rehired-after-awol.ts and
    // awol-mailed-no-outcome.ts read the same way. The card itself is behind
    // requireAdmin() in admin/layout.tsx.
    const admin = createAdminClient()
    // fetchAllRows pages past PostgREST's 1000-row cap so the count (card badge
    // + drill subtitle) is accurate AND the drill list / CSV export are complete.
    let rows: CompletenessRow[]
    try {
      rows = await fetchAllRows<CompletenessRow>(() => (admin as any)
        .from('v_employee_profile_completeness')
        .select('id, full_name, guard_code, missing')
        .order('id'))
    } catch {
      return {
        key: KEY,
        label: LABEL,
        classification: CLASSIFICATION,
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL,
        unavailable: true,
      }
    }

    const items: AnomalyItem[] = rows.map((r) => {
      const detail = `Missing: ${summarizeMissing(r.missing)}`
      return {
        id: r.id,
        name: r.full_name || '(no name)',
        // Link straight to the edit form so the admin can fill the gaps.
        href: `/dashboard/admin/human-resources/employees/${r.id}/edit`,
        subText: r.guard_code ? `${detail} · ${r.guard_code}` : detail,
        severity: 'warn',
      }
    })

    const count = items.length
    return {
      key: KEY,
      label: LABEL,
      classification: CLASSIFICATION,
      count,
      severity: count > 0 ? 'warn' : 'ok',
      items,
      drillHref: DRILL,
    }
  },
}
