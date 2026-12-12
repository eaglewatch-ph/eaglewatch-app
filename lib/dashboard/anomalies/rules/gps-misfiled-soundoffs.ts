import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { THRESHOLDS } from '../thresholds'
import { describeNearest, getGpsMisfiledClusters, severityForCluster } from '@/lib/dashboard/gps-misfiled'

const KEY = 'gps-misfiled-soundoffs'
const LABEL = 'Sound-offs filed far from the guard’s GPS'
const DRILL = '/dashboard/admin/anomalies/gps-misfiled-soundoffs'
const CLASSIFICATION = 'operations' as const

/**
 * Guards whose sound-offs consistently land tens of kilometres from the store
 * they filed against — hours booked to the wrong client, and at the wrong
 * client's site the duty looks like an unauthorized post that nobody
 * authorized.
 *
 * Distinct from `misfiled-guards`, which compares a guard's HOME assignment to
 * where they file. That rule is blind to this failure: here the home assignment
 * is CORRECT and the sound-off row is wrong, so `v_misfiled_guards` (dominant
 * store ≥5 rows in 45d) either sees nothing or would "fix" it by moving the
 * guard's home to the store they were never at. The two rules are complements —
 * this one is grounded in measured position, not filing habit.
 *
 * 🚨 A far sound-off has TWO possible causes and they look identical row by row:
 * the guard filed at the wrong store, or the STORE's pin is wrong. The RPC
 * therefore excludes any store that `wrongly_pinned_detachments` confirms —
 * those are reported by `wrongly-pinned-detachments` instead, where the repair
 * is a `detachments` fix. Suppression needs 2+ guards at the site; a
 * single-guard site is genuinely ambiguous and stays on this card.
 *
 * Which is why "actually near" now competes the FILED store against every other
 * one. When the store the guard picked still wins, nothing in the fleet is
 * closer to where they stand — so it is that site's pin that is wrong, and the
 * row says so instead of naming the least-far stranger 160 km away.
 */
export const gpsMisfiledSoundoffsRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, today }): Promise<AnomalyResult> {
    let clusters
    try {
      clusters = await getGpsMisfiledClusters(supabase)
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

    const items: AnomalyItem[] = clusters.map((c) => {
      const where = describeNearest(c)
      const detail =
        `Files at ${c.filed_detachment_name ?? '(unknown store)'} · ${where} · ` +
        `${Math.round(c.median_km)} km off · ${c.far_rows}/${c.total_rows} rows`
      return {
        // A guard can hold more than one cluster (different filed stores), so
        // the guard id alone is not unique — key on the pair.
        id: `${c.guard_id}:${c.filed_detachment_id}`,
        name: c.guard_name || c.guard_code || '(no name)',
        href: `/dashboard/admin/anomalies/gps-misfiled-soundoffs`,
        subText: c.guard_code ? `${detail} · ${c.guard_code}` : detail,
        severity: severityForCluster(c, today, THRESHOLDS.gpsMisfileLiveDays),
      }
    })

    const count = items.length
    const live = items.filter((i) => i.severity === 'danger').length
    return {
      key: KEY,
      label: LABEL,
      classification: CLASSIFICATION,
      count,
      severity: live > 0 ? 'danger' : count > 0 ? 'warn' : 'ok',
      items,
      drillHref: DRILL,
      subtitle:
        live > 0
          ? `${live} still filing — hours are landing on the wrong client now`
          : count > 0
            ? 'Repair the sound-off rows, not the DTR'
            : undefined,
    }
  },
}
