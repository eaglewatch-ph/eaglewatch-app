import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { getMisfiledGuards } from '@/lib/dashboard/misfiled-guards'

const KEY = 'misfiled-guards'
const LABEL = 'Guards filing at the wrong store'
const DRILL = '/dashboard/admin/anomalies/misfiled-guards'
const CLASSIFICATION = 'operations' as const

// Active guards whose sound-offs consistently land on a store OTHER than their
// home assignment. Their duty is invisible to whoever monitors that store's
// home roster (reported: SG Caracas). Each item deep-links to the employee edit
// form; the drill page offers a one-click reassign to the store they actually
// cover. See lib/dashboard/misfiled-guards.ts + v_misfiled_guards.
export const misfiledGuardsRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase }): Promise<AnomalyResult> {
    let rows
    try {
      rows = await getMisfiledGuards(supabase)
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
      const detail = `Files at ${r.actual_name ?? 'another store'} · home ${r.home_name ?? '(none)'} · ${r.recent_soundoffs}×`
      return {
        id: r.id,
        name: r.full_name || '(no name)',
        // Deep-link to the employee edit form to inspect/fix the assignment;
        // the drill page (drillHref) is where the one-click reassign lives.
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
      subtitle: count > 0 ? 'Reassign home to the store they actually cover' : undefined,
    }
  },
}
