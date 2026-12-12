import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { THRESHOLDS } from '../thresholds'
import { addDaysPHT } from '@/lib/datetime/pht'
import { EMPLOYEE_OUT_GUARD_TRACKER_STATUSES } from '@/lib/employee-statuses'
import { ALL_TRACKER_MOVEMENTS } from '@/app/dashboard/admin/deployment/guard-movement/tracker/categories'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'

/** Chunk an array into sub-arrays of at most `size` items. */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

/**
 * Pure helper — returns true when an out-by-status guard has been out longer
 * than the stale threshold and has no movement record.
 *
 * outSince is a PHT YYYY-MM-DD date derived from employees_status_audit.changed_at
 * (the latest change landing on the current status).
 * null (no audit row) → not flagged (cannot determine age without an audit row).
 *
 * A guard is stale when outSince < (today − thresholdDays), i.e. strictly MORE
 * than thresholdDays old.
 */
export function isStaleOutNoMovement(
  outSince: string | null,
  today: string,
  thresholdDays: number,
): boolean {
  if (!outSince) return false
  return outSince < addDaysPHT(today, -thresholdDays)
}

// ---------------------------------------------------------------------------
// AnomalyRule
// ---------------------------------------------------------------------------

const RULE_KEY = 'stale-out-no-movement'
const RULE_LABEL = 'Stale out-guards (no movement)'
const DRILL_HREF = '/dashboard/admin/deployment/guard-movement/tracker?missing=1'

function unavailableResult(): AnomalyResult {
  return {
    key: RULE_KEY,
    label: RULE_LABEL,
    classification: 'deployment',
    count: 0,
    severity: 'ok',
    items: [],
    drillHref: DRILL_HREF,
    unavailable: true,
  }
}

export const staleOutNoMovementRule: AnomalyRule = {
  key: RULE_KEY,
  label: RULE_LABEL,
  classification: 'deployment',

  async compute({ supabase, today }): Promise<AnomalyResult> {
    // 1. Fetch all out-by-status guards (the 13 canonical out statuses).
    const { data: employees, error: empError } = await (supabase as any)
      .from('employees')
      .select('id, full_name, guard_code, detachment_id, status')
      .in('status', [...EMPLOYEE_OUT_GUARD_TRACKER_STATUSES])

    if (empError) return unavailableResult()

    const population = (employees ?? []) as {
      id: string
      full_name: string | null
      guard_code: string | null
      detachment_id: string | null
      status: string
    }[]

    if (population.length === 0) {
      return {
        key: RULE_KEY,
        label: RULE_LABEL,
        classification: 'deployment',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL_HREF,
      }
    }

    const allIds = population.map((e) => e.id)

    // 2. Find which guards have a tracker movement record
    //    (acknowledged / flagged / approved_back_to_duty + movement_type ∈ ALL_TRACKER_MOVEMENTS).
    //    Chunked ≤50 per query (CLAUDE.md hard rule: never 100+ UUIDs in .in()).
    const withMovementSet = new Set<string>()
    for (const ids of chunk(allIds, 50)) {
      const { data: movements } = await (supabase as any)
        .from('guard_movement_reports')
        .select('guard_id')
        .in('guard_id', ids)
        .in('review_status', ['acknowledged', 'flagged', 'approved_back_to_duty'])
        .in('movement_type', [...ALL_TRACKER_MOVEMENTS])

      for (const m of movements ?? []) {
        if (m.guard_id) withMovementSet.add(m.guard_id)
      }
    }

    // 3. Status-only population = out-by-status guards with NO movement record.
    const statusOnly = population.filter((e) => !withMovementSet.has(e.id))

    if (statusOnly.length === 0) {
      return {
        key: RULE_KEY,
        label: RULE_LABEL,
        classification: 'deployment',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL_HREF,
      }
    }

    // 4. Fetch employees_status_audit to determine "out since" per guard.
    //    We want the latest changed_at where new_status = guard's current status.
    //    Chunked ≤50 per query.
    const statusOnlyIds = statusOnly.map((e) => e.id)
    const auditRows: { employee_id: string; new_status: string; changed_at: string }[] = []
    for (const ids of chunk(statusOnlyIds, 50)) {
      const { data: rows } = await (supabase as any)
        .from('employees_status_audit')
        .select('employee_id, new_status, changed_at')
        .in('employee_id', ids)
        .order('changed_at', { ascending: false })

      for (const row of rows ?? []) {
        auditRows.push(row)
      }
    }

    // Build outSince map: for each guard, take the latest changed_at where
    // new_status matches their current status. Convert to PHT YYYY-MM-DD.
    const outSinceMap = new Map<string, string>()
    const currentStatusById = new Map(population.map((e) => [e.id, e.status]))

    for (const row of auditRows) {
      if (outSinceMap.has(row.employee_id)) continue // already have the latest (rows are DESC)
      const currentStatus = currentStatusById.get(row.employee_id)
      if (row.new_status === currentStatus) {
        // Convert UTC timestamptz → PHT YYYY-MM-DD (UTC+8)
        const phtDate = new Date(new Date(row.changed_at).getTime() + 8 * 3600_000)
          .toISOString()
          .slice(0, 10)
        outSinceMap.set(row.employee_id, phtDate)
      }
    }

    // 5. Flag guards where isStaleOutNoMovement(outSince, today, threshold).
    //    Sort oldest-first (most stale first) for usefulness.
    const flagged = statusOnly
      .map((e) => ({
        employee: e,
        outSince: outSinceMap.get(e.id) ?? null,
      }))
      .filter(({ outSince }) =>
        isStaleOutNoMovement(outSince, today, THRESHOLDS.staleOutNoMovementDays),
      )
      .sort((a, b) => {
        // Null outSince (should be filtered out above) last; else ascending date (oldest first)
        if (!a.outSince) return 1
        if (!b.outSince) return -1
        return a.outSince < b.outSince ? -1 : a.outSince > b.outSince ? 1 : 0
      })

    const items: AnomalyItem[] = flagged.map(({ employee: e, outSince }) => {
      const statusLabel = MOVEMENT_LABEL[e.status] ?? e.status
      return {
        id: e.id,
        name: e.full_name ?? e.guard_code ?? e.id,
        subText: `out since ${outSince} · ${statusLabel} · no movement`,
        // Link to the employee profile so admin can act on the specific guard.
        href: `/dashboard/admin/human-resources/employees/${e.id}`,
        severity: 'warn',
      }
    })

    const count = items.length
    const severity: 'warn' | 'ok' = count > 0 ? 'warn' : 'ok'

    return {
      key: RULE_KEY,
      label: RULE_LABEL,
      classification: 'deployment',
      count,
      severity,
      items,
      drillHref: DRILL_HREF,
    }
  },
}
