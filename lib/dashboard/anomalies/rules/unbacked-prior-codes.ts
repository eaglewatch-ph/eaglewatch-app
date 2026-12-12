// lib/dashboard/anomalies/rules/unbacked-prior-codes.ts
//
// Tripwire for prior-guard-code drift. Reads `v_prior_code_orphans`
// (migration 20260803150100), which is empty in a healthy database — this card
// is expected to sit at 0 and light up only on regression, the same shape as
// `episode-missing-date` from PR #751.
//
// WHAT AN ORPHAN IS
//
// `employees.previous_guard_codes` is NOT stored-authoritative. It is DERIVED
// from `employee_employment_episodes` by `_sync_previous_guard_codes_from_episodes()`,
// which fires on ANY episode insert/update/delete for that employee and REPLACES
// the entire array with what it can derive (rows with a guard_code, a non-null
// exit_reason, and a code different from the employee's current one).
//
// So the two can disagree in two directions, and this rule surfaces both:
//
//   • 'unbacked' — a code sits in the ARRAY with no backing marker episode.
//     This is ARMED DATA LOSS. Nothing is wrong yet, but the next episode write
//     for that guard — a movement, a status change, the biweekly roster reseed —
//     recomputes the array and the code is gone. No error, no log, one array
//     quietly shorter. That is how this class hid for months: 141 codes across
//     129 employees, materialised by 20260728010600 only after one of them
//     (one guard's prior code) was actually lost.
//
//   • 'underived' — a closed EPISODE carries a code the array does not. Nothing
//     is lost, but the code is invisible to guard-code search and to the
//     external-sheet / vendor-CSV matching that invariant #16 depends on, until
//     something happens to touch that guard's episodes and the trigger heals it.
//
// WHY IT SHOULD STAY AT 0
//
// The roster-reseed RPC — historically the main producer — now mints a marker
// episode for every code it writes and resyncs the rows it touched
// (20260803150000), and it aborts its own chunk if a code goes missing. The UI
// guard-code edit archives the old code only when an admin explicitly asks
// (typo fixes must NOT be archived as real prior codes). If this card goes
// non-zero, some OTHER path is writing the array without a marker.
//
// THE FIX when it fires: give the code its marker episode (source
// 'legacy_array', exit_reason 'unknown_legacy', no dates — spec §1.3, and the
// reason `episode-missing-date` deliberately skips that source). Never "clean
// up" the array instead: the array is the derived copy, the episodes are the
// ledger.

import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'

const KEY = 'unbacked-prior-codes'
const LABEL = 'Prior guard codes missing their marker episode'
const DRILL = '/dashboard/admin/anomalies/unbacked-prior-codes'
const CLASSIFICATION = 'hr' as const

export type OrphanDirection = 'unbacked' | 'underived'

export const DIRECTION_LABELS: Record<OrphanDirection, string> = {
  unbacked: 'In the array, no marker episode — will be wiped on the next episode write',
  underived: 'Has an episode, missing from the array — invisible to code search',
}

type Row = {
  employee_id: string
  full_name: string | null
  guard_code: string | null
  status: string | null
  employee_type: string | null
  code: string
  direction: OrphanDirection
}

const EMPTY_OK: AnomalyResult = {
  key: KEY, label: LABEL, classification: CLASSIFICATION,
  count: 0, severity: 'ok', items: [], drillHref: DRILL,
}

export const unbackedPriorCodesRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let rows: Row[]
    try {
      // The view has no `id` column, so the paging tiebreak must be its own
      // composite key — (employee, direction, code) is unique by construction.
      rows = await fetchAllRows<Row>(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        () => (supabase as any)
          .from('v_prior_code_orphans')
          .select('employee_id, full_name, guard_code, status, employee_type, code, direction'),
        1000,
        { tiebreak: ['employee_id', 'direction', 'code'] },
      )
    } catch {
      return { ...EMPTY_OK, unavailable: true }
    }

    const items: AnomalyItem[] = rows.map((r) => {
      const current = r.guard_code ? `now ${r.guard_code}` : 'no current code'
      const statusLabel = r.status
        ? (STATUS_LABELS[r.status as EmployeeStatus] ?? r.status)
        : '—'
      return {
        // Unique per row: one employee can hold several orphaned codes, and the
        // same code can in principle appear in both directions.
        id: `${r.employee_id}:${r.direction}:${r.code}`,
        name: r.full_name || '(no name)',
        // Straight to the profile — the employment timeline tab is where the
        // marker episode is added.
        href: `/dashboard/admin/human-resources/employees/${r.employee_id}`,
        subText: `${r.code} · ${current} · ${statusLabel} · ${DIRECTION_LABELS[r.direction]}`,
        severity: 'warn',
      }
    })

    const count = items.length
    if (count === 0) return EMPTY_OK

    const armed = rows.filter((r) => r.direction === 'unbacked').length
    return {
      key: KEY, label: LABEL, classification: CLASSIFICATION,
      count,
      severity: 'warn',
      items,
      drillHref: DRILL,
      subtitle: armed > 0
        ? `${armed} code(s) will be lost on the next episode write — add the marker episode`
        : 'Codes hidden from guard-code search until their next episode write',
    }
  },
}
