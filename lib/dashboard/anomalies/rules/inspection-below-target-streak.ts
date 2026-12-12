// lib/dashboard/anomalies/rules/inspection-below-target-streak.ts
// Drill: inspection-enabled detachments whose compliance sat below the floor
// for N consecutive APPLICABLE days. Sibling of inspection-zero-checks, which
// answers the single-shift question; this one answers the trend question.
//
// The floor (70%) is deliberately NOT the per-site target_pct (ANE's is 90).
// target_pct is the aspiration a site is measured against; the floor is the
// point at which somebody should be told. They are different numbers.
import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { THRESHOLDS } from '../thresholds'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { addDaysPHT } from '@/lib/datetime/pht'

const DRILL_HREF = '/dashboard/admin/anomalies/inspection-below-target-streak'

export type DayCompliance = {
  day: string
  filed: number
  required: number
  /** False when nothing was required or nobody was on DAR — the day is skipped. */
  applicable: boolean
}

/**
 * Length of the trailing run of APPLICABLE days whose credited compliance is
 * strictly below `floorPct`.
 *
 * Non-applicable days are skipped rather than treated as breaking the run:
 * nobody was rostered, so there was nothing to miss, and letting one unmanned
 * Sunday reset the alarm would hide a genuinely failing site. This mirrors the
 * compliance matrix, which renders `*` for a no-DAR cell instead of a red zero.
 */
export function belowTargetStreak(days: DayCompliance[], floorPct: number): number {
  let streak = 0
  for (let i = days.length - 1; i >= 0; i--) {
    const d = days[i]
    if (!d.applicable || d.required <= 0) continue
    const credited = Math.min(d.filed, d.required)
    const pct = (credited / d.required) * 100
    if (pct >= floorPct) break
    streak++
  }
  return streak
}

const EMPTY_OK: AnomalyResult = {
  key: 'inspection-below-target-streak',
  label: 'Inspection sites below target for consecutive days',
  classification: 'deployment',
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL_HREF,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const inspectionBelowTargetStreakRule: AnomalyRule = {
  key: 'inspection-below-target-streak',
  label: 'Inspection sites below target for consecutive days',
  classification: 'deployment',

  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    const { supabase, today } = ctx
    const floor = THRESHOLDS.inspectionBelowTargetFloorPct
    const needDays = THRESHOLDS.inspectionBelowTargetStreakDays

    /* eslint-disable @typescript-eslint/no-explicit-any */
    const { data: cfgs, error: cfgErr } = await (supabase as any)
      .from('inspection_configs')
      .select('detachments!detachment_id(id, name, status)')
      .eq('enabled', true)
    if (cfgErr) return UNAVAILABLE

    const dets = ((cfgs ?? []) as any[])
      .map((r) => r.detachments)
      .filter((d: any) => d?.id && (DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(d.status))
      .map((d: any) => ({ id: d.id as string, name: (d.name as string) ?? 'Detachment' }))
    if (dets.length === 0) return EMPTY_OK

    // Read a window a little longer than the streak so a leading non-applicable
    // run doesn't starve the check.
    const from = addDaysPHT(today, -(needDays * 3))
    const { data: rows, error: rpcErr } = await (supabase as any)
      .rpc('get_inspection_compliance_multi', {
        p_detachment_ids: dets.map((d) => d.id), p_from: from, p_to: today,
      })
    if (rpcErr) return UNAVAILABLE
    /* eslint-enable @typescript-eslint/no-explicit-any */

    type Row = {
      detachment_id: string; day: string; filed: number; required: number; dar_filed: boolean
    }
    const byDet = new Map<string, Map<string, DayCompliance>>()
    for (const r of (rows ?? []) as Row[]) {
      let days = byDet.get(r.detachment_id)
      if (!days) { days = new Map(); byDet.set(r.detachment_id, days) }
      const cur = days.get(r.day) ?? { day: r.day, filed: 0, required: 0, applicable: false }
      cur.filed += r.filed ?? 0
      cur.required += r.required ?? 0
      // A day is applicable once ANY of its cells had somebody on DAR.
      if (r.dar_filed) cur.applicable = true
      days.set(r.day, cur)
    }

    const items: AnomalyItem[] = []
    for (const det of dets) {
      const days = [...(byDet.get(det.id)?.values() ?? [])].sort((a, b) => a.day.localeCompare(b.day))
      const streak = belowTargetStreak(days, floor)
      if (streak < needDays) continue
      items.push({
        id: det.id,
        name: det.name,
        subText: `${streak} consecutive days below ${floor}%`,
        href: `/dashboard/admin/reports/post-inspections?tab=compliance&det=${det.id}`,
        severity: 'danger',
      })
    }

    return { ...EMPTY_OK, count: items.length, severity: items.length > 0 ? 'danger' : 'ok', items }
  },
}
