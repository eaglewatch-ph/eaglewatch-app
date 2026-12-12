import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import type { Severity } from '../thresholds'

/** Pure helper: summarise a list of overdue rows into a count + severity. */
export function summarizeOverdue(rows: { id: string }[]): { count: number; severity: Severity } {
  const count = rows.length
  return { count, severity: count > 0 ? 'danger' : 'ok' }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Chunk an array into sub-arrays of at most `size` items. */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

// ---------------------------------------------------------------------------
// AnomalyRule
// ---------------------------------------------------------------------------

export const unaccountedRule: AnomalyRule = {
  key: 'people-unaccounted',
  label: 'People unaccounted for',
  classification: 'deployment',

  async compute({ supabase }): Promise<AnomalyResult> {
    const { data, error } = await (supabase as any)
      .from('v_overdue_movements')
      .select('id, guard_id, detachment_id, movement_type, expected_return')

    if (error) {
      return {
        key: 'people-unaccounted',
        label: 'People unaccounted for',
        classification: 'deployment',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: '/dashboard/admin/deployment/guard-movement',
        unavailable: true,
      }
    }

    const rows: {
      id: string
      guard_id: string | null
      detachment_id: string | null
      movement_type: string | null
      expected_return: string | null
    }[] = data ?? []

    if (rows.length === 0) {
      return {
        key: 'people-unaccounted',
        label: 'People unaccounted for',
        classification: 'deployment',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: '/dashboard/admin/deployment/guard-movement',
      }
    }

    // Batch-resolve guard names (≤50 per query)
    const guardIds = [...new Set(rows.map((r) => r.guard_id).filter((id): id is string => Boolean(id)))]
    const guardMap = new Map<string, string>()
    for (const ids of chunk(guardIds, 50)) {
      const { data: guards } = await (supabase as any)
        .from('employees')
        .select('id, full_name')
        .in('id', ids)
      for (const g of guards ?? []) guardMap.set(g.id, g.full_name)
    }

    // Batch-resolve detachment names (≤50 per query)
    const detIds = [...new Set(rows.map((r) => r.detachment_id).filter((id): id is string => Boolean(id)))]
    const detMap = new Map<string, string>()
    for (const ids of chunk(detIds, 50)) {
      const { data: dets } = await (supabase as any)
        .from('detachments')
        .select('id, name')
        .in('id', ids)
      for (const d of dets ?? []) detMap.set(d.id, d.name)
    }

    // Build AnomalyItem[]
    const items: AnomalyItem[] = rows.map((row) => {
      const guardName = (row.guard_id ? guardMap.get(row.guard_id) : undefined) ?? 'Guard'
      const detName = (row.detachment_id ? detMap.get(row.detachment_id) : undefined) ?? 'Unknown detachment'
      const movType = String(row.movement_type ?? '').replace(/_/g, ' ')
      const since = row.expected_return ?? '?'
      return {
        id: row.id,
        name: guardName,
        subText: `${movType} · overdue since ${since} · ${detName}`,
        href: '/dashboard/admin/deployment/guard-movement?focus=' + row.id,
        severity: 'danger' as Severity,
      }
    })

    const { count, severity } = summarizeOverdue(rows)

    return {
      key: 'people-unaccounted',
      label: 'People unaccounted for',
      classification: 'deployment',
      count,
      severity,
      items,
      drillHref: '/dashboard/admin/deployment/guard-movement',
    }
  },
}
