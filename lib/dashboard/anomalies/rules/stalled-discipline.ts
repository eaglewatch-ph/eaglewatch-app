import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { THRESHOLDS } from '../thresholds'
import { addDaysPHT, formatPhtRelative } from '@/lib/datetime/pht'
import { createAdminClient } from '@/lib/supabase/admin'

/** Chunk an array into sub-arrays of at most `size` items. */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

export { isStalled } from './stalled-discipline-predicate'

// ---------------------------------------------------------------------------
// AnomalyRule
// ---------------------------------------------------------------------------

export const stalledDisciplineRule: AnomalyRule = {
  key: 'stalled-discipline',
  label: 'Stalled discipline cases',
  classification: 'discipline',

  async compute({ supabase, today }): Promise<AnomalyResult> {
    const cutoff = addDaysPHT(today, -THRESHOLDS.stalledDisciplineDays)

    const { data: rows, error } = await (supabase as any)
      .from('ias_records')
      .select('id, guard_id, detachment_id, filed_at, action_taken, blotter_case_no')
      .is('action_taken', null)
      .is('voided_at', null)
      .lt('filed_at', cutoff + 'T00:00:00+08:00')

    if (error) {
      return {
        key: 'stalled-discipline',
        label: 'Stalled discipline cases',
        classification: 'discipline',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: '/dashboard/admin/discipline-cases?status=stalled',
        unavailable: true,
      }
    }

    const records = (rows ?? []) as {
      id: string
      guard_id: string
      detachment_id: string | null
      filed_at: string | null
      action_taken: string | null
      blotter_case_no: string | null
    }[]

    if (records.length === 0) {
      return {
        key: 'stalled-discipline',
        label: 'Stalled discipline cases',
        classification: 'discipline',
        count: 0,
        severity: 'ok',
        items: [],
        drillHref: '/dashboard/admin/discipline-cases?status=stalled',
      }
    }

    // Batch-resolve guard names (≤50 per query)
    const guardIds = [...new Set(records.map((r) => r.guard_id).filter(Boolean))]
    const guardMap = new Map<string, string>()
    for (const ids of chunk(guardIds, 50)) {
      const { data: guards } = await (supabase as any)
        .from('employees')
        .select('id, full_name')
        .in('id', ids)
      for (const g of guards ?? []) guardMap.set(g.id, g.full_name)
    }

    // Batch-resolve detachment names (≤50 per query)
    const detIds = [...new Set(records.map((r) => r.detachment_id).filter(Boolean))]
    const detMap = new Map<string, string>()
    for (const ids of chunk(detIds, 50)) {
      const { data: dets } = await (supabase as any)
        .from('detachments')
        .select('id, name')
        .in('id', ids)
      for (const d of dets ?? []) detMap.set(d.id, d.name)
    }

    const items: AnomalyItem[] = records.map((r) => {
      const guardName = guardMap.get(r.guard_id) ?? 'Guard'
      const detName = r.detachment_id ? (detMap.get(r.detachment_id) ?? 'Unknown detachment') : 'Unknown detachment'
      const caseLabel = r.blotter_case_no ?? 'IAS'
      return {
        id: r.id,
        name: `${caseLabel} · ${guardName}`,
        subText: `no action since ${r.filed_at?.slice(0, 10) ?? '?'} · ${detName}`,
        href: '/dashboard/admin/discipline-cases?status=stalled',
        severity: 'danger',
      }
    })

    const count = items.length
    const severity = count > 0 ? 'danger' : 'ok'

    // Subtitle: when any stalled case has been nudged, surface the most-recent nudge.
    let subtitle: string | undefined
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sb = createAdminClient() as any
      const stalledIds = records.map((r) => r.id)
      let maxAt: string | null = null
      for (const ids of chunk(stalledIds, 50)) {
        const { data } = await sb
          .from('discipline_case_nudges')
          .select('nudged_at')
          .in('ias_record_id', ids)
          .order('nudged_at', { ascending: false })
          .limit(1)
        const top = (data ?? [])[0]?.nudged_at as string | undefined
        if (top && (!maxAt || top > maxAt)) maxAt = top
      }
      // Server-only rule (createAdminClient() above) — a fresh Date.now() read
      // here has no hydration exposure, unlike the client call sites of
      // formatPhtRelative. nowSec is just required now; this is that default.
      if (maxAt) subtitle = `last nudged ${formatPhtRelative(Math.floor(Date.parse(maxAt) / 1000), Math.floor(Date.now() / 1000))}`
    } catch { /* subtitle is best-effort; never fail the rule */ }

    return {
      key: 'stalled-discipline',
      label: 'Stalled discipline cases',
      classification: 'discipline',
      count,
      severity,
      items,
      subtitle,
      subtitleTone: 'info' as const,
      drillHref: '/dashboard/admin/discipline-cases?status=stalled',
    }
  },
}
