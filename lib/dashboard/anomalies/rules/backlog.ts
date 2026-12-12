import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { THRESHOLDS } from '../thresholds'
import { addDaysPHT } from '@/lib/datetime/pht'

/** Chunk an array into sub-arrays of at most `size` items. */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

/**
 * Pure helper — returns true when a biometric violation has been pending
 * for longer than the backlog threshold (7 days by default).
 */
export function isBacklogged(createdAt: string, today: string): boolean {
  return createdAt.slice(0, 10) < addDaysPHT(today, -THRESHOLDS.violationBacklogDays)
}

// ---------------------------------------------------------------------------
// AnomalyRule
// ---------------------------------------------------------------------------

export const backlogRule: AnomalyRule = {
  key: 'violation-backlog',
  label: 'Unreviewed violation backlog',
  classification: 'discipline',

  async compute({ supabase, today }): Promise<AnomalyResult> {
    const cutoff = addDaysPHT(today, -THRESHOLDS.violationBacklogDays)

    const { data: rows, error } = await (supabase as any)
      .from('biometric_violations')
      .select('id, guard_id, detachment_id, violation_type, created_at')
      .eq('status', 'pending')
      .lt('created_at', cutoff + 'T00:00:00+08:00')

    if (error) {
      return {
        key: 'violation-backlog',
        label: 'Unreviewed violation backlog',
        classification: 'discipline',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: '/dashboard/admin/deployment/biometrics',
        unavailable: true,
      }
    }

    const violations = (rows ?? []) as {
      id: string
      guard_id: string
      detachment_id: string | null
      violation_type: string | null
      created_at: string
    }[]

    if (violations.length === 0) {
      return {
        key: 'violation-backlog',
        label: 'Unreviewed violation backlog',
        classification: 'discipline',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: '/dashboard/admin/deployment/biometrics',
      }
    }

    // Batch-resolve guard names (≤50 per query)
    const guardIds = [...new Set(violations.map((r) => r.guard_id).filter(Boolean))]
    const guardMap = new Map<string, string>()
    for (const ids of chunk(guardIds, 50)) {
      const { data: guards } = await (supabase as any)
        .from('employees')
        .select('id, full_name')
        .in('id', ids)
      for (const g of guards ?? []) guardMap.set(g.id, g.full_name)
    }

    // Batch-resolve detachment names (≤50 per query)
    const detIds = [...new Set(violations.map((r) => r.detachment_id).filter(Boolean))]
    const detMap = new Map<string, string>()
    for (const ids of chunk(detIds, 50)) {
      const { data: dets } = await (supabase as any)
        .from('detachments')
        .select('id, name')
        .in('id', ids)
      for (const d of dets ?? []) detMap.set(d.id, d.name)
    }

    const items: AnomalyItem[] = violations.map((r) => {
      const guardName = guardMap.get(r.guard_id) ?? 'Guard'
      const detName = r.detachment_id ? (detMap.get(r.detachment_id) ?? 'Unknown detachment') : 'Unknown detachment'
      const typeLabel = String(r.violation_type ?? 'violation').replace(/_/g, ' ')
      return {
        id: r.id,
        name: guardName,
        subText: `${typeLabel} · pending since ${r.created_at.slice(0, 10)} · ${detName}`,
        href: '/dashboard/admin/deployment/biometrics',
        severity: 'warn',
      }
    })

    const count = items.length
    const severity = count > 0 ? 'warn' : 'ok'

    return {
      key: 'violation-backlog',
      label: 'Unreviewed violation backlog',
      classification: 'discipline',
      count,
      severity,
      items,
      drillHref: '/dashboard/admin/deployment/biometrics',
    }
  },
}
