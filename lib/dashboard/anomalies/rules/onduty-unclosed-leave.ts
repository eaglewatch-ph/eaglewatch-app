// lib/dashboard/anomalies/rules/onduty-unclosed-leave.ts
import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import type { Severity } from '../thresholds'

const RULE_KEY = 'onduty-unclosed-leave'
const RULE_LABEL = 'On-duty guards with unclosed overdue leave'
const DRILL = '/dashboard/admin/anomalies/onduty-unclosed-leave'

export type OverdueGuardClass = 'auto_close' | 'needs_review' | 'genuinely_out'

/** Pure: how the stale-leave sweep treats a guard's stored status. MUST stay
 *  semantically identical to close_stale_leave_returns (migration
 *  20260709170000): on_duty auto-closes; borrowed / issued_assignment_order
 *  are reported for manual review; everything else is the overdue view
 *  working as intended. */
export function classifyOverdueGuardStatus(
  status: string | null | undefined,
): OverdueGuardClass {
  if (status === 'on_duty') return 'auto_close'
  if (status === 'borrowed' || status === 'issued_assignment_order') return 'needs_review'
  return 'genuinely_out'
}

/** Pure: severity for the count. Any drift is a data-integrity warn. */
export function onDutyUnclosedSeverity(count: number): Severity {
  return count > 0 ? 'warn' : 'ok'
}

/** Chunk an array into sub-arrays of at most `size` items. */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

function unavailableResult(): AnomalyResult {
  return {
    key: RULE_KEY,
    label: RULE_LABEL,
    classification: 'deployment',
    count: 0,
    severity: 'ok',
    items: [],
    drillHref: DRILL,
    unavailable: true,
  }
}

/**
 * Guards whose stored employees.status is on_duty but who still have an OPEN
 * overdue leave in v_overdue_movements — the supervisor roster demotes them to
 * "AWOL (Unverified)" so they silently vanish from the On Duty count. The
 * close_stale_leave_returns sweep (run after every roster import) files the
 * closing AO for exactly this cohort; a nonzero here means drift crept in
 * between imports — run scripts/close-stale-leave-returns.mjs.
 */
export const onDutyUnclosedLeaveRule: AnomalyRule = {
  key: RULE_KEY,
  label: RULE_LABEL,
  classification: 'deployment',

  async compute({ supabase }): Promise<AnomalyResult> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: rows, error } = await (supabase as any)
      .from('v_overdue_movements')
      .select('guard_id, expected_return, movement_type')

    if (error) return unavailableResult()

    const overdue = (rows ?? []) as {
      guard_id: string | null
      expected_return: string | null
      movement_type: string | null
    }[]

    // Group open overdue leaves per guard (one anomaly item per guard).
    const byGuard = new Map<string, { types: Set<string>; dueBack: string }>()
    for (const r of overdue) {
      if (!r.guard_id) continue
      const cur = byGuard.get(r.guard_id) ?? { types: new Set<string>(), dueBack: '' }
      if (r.movement_type) cur.types.add(r.movement_type)
      if (r.expected_return && r.expected_return > cur.dueBack) cur.dueBack = r.expected_return
      byGuard.set(r.guard_id, cur)
    }

    if (byGuard.size === 0) {
      return {
        key: RULE_KEY,
        label: RULE_LABEL,
        classification: 'deployment',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: DRILL,
      }
    }

    // Batch-resolve guard status/name/current-detachment (<=50 per .in()).
    const guardIds = [...byGuard.keys()]
    const empMap = new Map<string, { name: string; status: string; detId: string | null }>()
    for (const ids of chunk(guardIds, 50)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data } = await (supabase as any)
        .from('employees')
        .select('id, full_name, status, detachment_id')
        .in('id', ids)
      for (const e of data ?? []) {
        empMap.set(e.id, { name: e.full_name ?? 'Guard', status: e.status, detId: e.detachment_id })
      }
    }

    // The anomaly counts the sweep's auto-close cohort (spec: identical semantics).
    const flagged = guardIds.filter(
      (id) => classifyOverdueGuardStatus(empMap.get(id)?.status) === 'auto_close',
    )

    const detIds = [...new Set(flagged.map((id) => empMap.get(id)?.detId).filter(Boolean))] as string[]
    const detMap = new Map<string, string>()
    for (const ids of chunk(detIds, 50)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data } = await (supabase as any)
        .from('detachments')
        .select('id, name')
        .in('id', ids)
      for (const d of data ?? []) detMap.set(d.id, d.name)
    }

    const items: AnomalyItem[] = flagged.map((guardId) => {
      const emp = empMap.get(guardId)
      const grp = byGuard.get(guardId)
      const detName = emp?.detId ? (detMap.get(emp.detId) ?? 'Unknown detachment') : 'Unknown detachment'
      const typeLabels = [...(grp?.types ?? [])].map((t) => t.replace(/_/g, ' ')).join(', ')
      return {
        id: guardId,
        name: emp?.name ?? 'Guard',
        subText: `${typeLabels} · due back ${grp?.dueBack || '?'} · ${detName}`,
        // Deep link to the guard's roster (where the demotion is visible).
        href: emp?.detId ? `/dashboard/supervisors-portal/roster?det=${emp.detId}` : DRILL,
        severity: 'warn' as const,
      }
    })

    return {
      key: RULE_KEY,
      label: RULE_LABEL,
      classification: 'deployment',
      count: items.length,
      severity: onDutyUnclosedSeverity(items.length),
      items,
      drillHref: DRILL,
    }
  },
}
