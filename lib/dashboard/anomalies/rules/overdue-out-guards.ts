// lib/dashboard/anomalies/rules/overdue-out-guards.ts
import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import type { Severity } from '../thresholds'

const RULE_KEY = 'overdue-out-guards'
const RULE_LABEL = 'Overdue out-guards'
const DRILL = '/dashboard/admin/deployment/guard-movement/tracker'

/** Pure: severity for the overdue-out-guards count. */
export function overdueSeverity(count: number): Severity {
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
 * Overdue out-guards: guards whose latest leave passed expected_return with no
 * closing movement (the tracker's Overdue cohort, from v_overdue_movements).
 * Surfaces the same operationally-critical number the Out-Guards tracker shows,
 * on the admin landing dashboard. This is an ALERT (warn) — distinct from the
 * navigational gray Out-Guards nav/tab badge (full out-population).
 */
export const overdueOutGuardsRule: AnomalyRule = {
  key: RULE_KEY,
  label: RULE_LABEL,
  classification: 'deployment',

  async compute({ supabase }): Promise<AnomalyResult> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: rows, error } = await (supabase as any)
      .from('v_overdue_movements')
      .select('id, guard_id, detachment_id, expected_return, movement_type')

    if (error) return unavailableResult()

    const overdue = (rows ?? []) as {
      id: string
      guard_id: string
      detachment_id: string | null
      expected_return: string | null
      movement_type: string | null
    }[]

    if (overdue.length === 0) {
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

    // Batch-resolve guard + detachment names (<=50 per .in()).
    const guardIds = [...new Set(overdue.map((r) => r.guard_id).filter(Boolean))]
    const guardMap = new Map<string, string>()
    for (const ids of chunk(guardIds, 50)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data } = await (supabase as any)
        .from('employees')
        .select('id, full_name')
        .in('id', ids)
      for (const g of data ?? []) guardMap.set(g.id, g.full_name)
    }

    const detIds = [...new Set(overdue.map((r) => r.detachment_id).filter(Boolean))] as string[]
    const detMap = new Map<string, string>()
    for (const ids of chunk(detIds, 50)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data } = await (supabase as any)
        .from('detachments')
        .select('id, name')
        .in('id', ids)
      for (const d of data ?? []) detMap.set(d.id, d.name)
    }

    const items: AnomalyItem[] = overdue.map((r) => {
      const guardName = guardMap.get(r.guard_id) ?? 'Guard'
      const detName = r.detachment_id
        ? (detMap.get(r.detachment_id) ?? 'Unknown detachment')
        : 'Unknown detachment'
      const typeLabel = String(r.movement_type ?? 'movement').replace(/_/g, ' ')
      const since = r.expected_return ? ` · due ${r.expected_return}` : ''
      return {
        id: r.id,
        name: guardName,
        subText: `${typeLabel}${since} · ${detName}`,
        href: DRILL,
        severity: 'warn' as const,
      }
    })

    return {
      key: RULE_KEY,
      label: RULE_LABEL,
      classification: 'deployment',
      count: items.length,
      severity: overdueSeverity(items.length),
      items,
      drillHref: DRILL,
    }
  },
}
