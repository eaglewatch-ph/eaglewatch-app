// lib/dashboard/anomalies/rules/inspection-zero-checks.ts
// Drill: inspection-enabled detachments whose most-recently-completed shift had
// ZERO non-voided checks despite having active assignments (required > 0).
// Distinct from the per-round missed-round finding — this is the whole-shift
// dashboard signal (spec line 65). Each item deep-links to the Post Inspections
// compliance report for that detachment.
import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { THRESHOLDS } from '../thresholds'
import { phtMinuteOfDay, inspectionDateForShift } from '@/lib/post-inspections/rounds'
import { shiftEndMinuteFor, normToShiftTimeline } from '@/lib/post-inspections/coverage'
import type { ComplianceCell } from '@/lib/post-inspections/compliance'
import type { InspectionRoundWindow, InspectionShift } from '@/lib/post-inspections/types'

const DRILL_HREF = '/dashboard/admin/anomalies/inspection-zero-checks'

/** Pure predicate: a completed shift with required > 0 and zero filed checks. */
export function isZeroCheckCompletedShift(x: { completed: boolean; filed: number; required: number }): boolean {
  return x.completed && x.required > 0 && x.filed === 0
}

const EMPTY_OK: AnomalyResult = {
  key: 'inspection-zero-checks',
  label: 'Inspection-enabled sites with a zero-check shift',
  classification: 'deployment',
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL_HREF,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const inspectionZeroChecksRule: AnomalyRule = {
  key: 'inspection-zero-checks',
  label: 'Inspection-enabled sites with a zero-check shift',
  classification: 'deployment',

  async compute(ctx: AnomalyCtx): Promise<AnomalyResult> {
    const { supabase } = ctx
    const nowMs = Date.now()

    // Enabled inspection detachments.
    const { data: cfgs, error: cfgErr } = await (supabase as any)
      .from('inspection_configs')
      .select('target_pct, detachments!detachment_id(id, name)')
      .eq('enabled', true)
    if (cfgErr) return UNAVAILABLE
    const dets = ((cfgs ?? []) as any[])
      .map((r) => ({ id: r.detachments?.id as string | undefined, name: (r.detachments?.name as string) ?? 'Detachment' }))
      .filter((d): d is { id: string; name: string } => !!d.id)
    if (dets.length === 0) return EMPTY_OK

    const items: AnomalyItem[] = []
    for (const det of dets) {
      // Round windows to know each shift's end.
      const { data: winData, error: winErr } = await (supabase as any)
        .from('inspection_round_windows').select('*').eq('detachment_id', det.id)
      if (winErr) return UNAVAILABLE
      const windows = (winData ?? []) as InspectionRoundWindow[]

      for (const shift of ['DS', 'NS'] as InspectionShift[]) {
        const shiftEnd = shiftEndMinuteFor(windows, shift)
        const nowNorm = normToShiftTimeline(phtMinuteOfDay(nowMs), shift)
        const completed = nowNorm >= shiftEnd + THRESHOLDS.inspectionZeroCheckGraceMin
        if (!completed) continue
        const effDate = inspectionDateForShift(shift, nowMs)

        // Compliance for this det/effDate, this shift.
        const { data: rpcRows, error: rpcErr } = await (supabase as any).rpc('get_inspection_compliance', {
          p_detachment_id: det.id, p_from: effDate, p_to: effDate,
        })
        if (rpcErr) return UNAVAILABLE
        const cells = ((rpcRows ?? []) as ComplianceCell[]).filter((c) => c.shift === shift)
        const required = cells.reduce((s, c) => s + (c.required ?? 0), 0)
        const filed = cells.reduce((s, c) => s + (c.filed ?? 0), 0)
        if (!isZeroCheckCompletedShift({ completed, filed, required })) continue

        items.push({
          id: `${det.id}:${shift}:${effDate}`,
          name: det.name,
          subText: `${shift} ${effDate} — 0 of ${required} checks filed`,
          href: `/dashboard/admin/reports/post-inspections?detachment=${det.id}`,
          severity: 'danger',
        })
      }
    }

    const count = items.length
    return { ...EMPTY_OK, count, severity: count > 0 ? 'danger' : 'ok', items }
  },
}
