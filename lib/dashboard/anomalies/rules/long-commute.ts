import type { AnomalyRule, AnomalyResult } from '../types'
import { THRESHOLDS } from '../thresholds'
import { loadTravelRows } from '@/lib/accessibility/travel-loader'
import { aggregateTravelByDetachment } from '@/lib/accessibility/travel-stats'
import { formatMinutes } from '@/lib/accessibility/travel-bands'
import { PRECISE_PRECISIONS } from '@/lib/accessibility/travel-verify'

/** Median > 2h across at least the min-guard floor of graded guards. The floor
 *  keeps a single long-commute guard at a small post from indicting the site. */
export function isLongCommuteSite(medianMinutes: number | null, gradedCount: number): boolean {
  return medianMinutes !== null
    && medianMinutes > THRESHOLDS.longCommuteMedianMinutes
    && gradedCount >= THRESHOLDS.longCommuteMinGuards
}

const DRILL = '/dashboard/admin/anomalies/long-commute'

const BASE = {
  key: 'long-commute',
  label: 'Long-commute detachments',
  classification: 'deployment',
  drillHref: DRILL,
} as const

const UNAVAILABLE: AnomalyResult = { ...BASE, count: 0, severity: 'ok', items: [], unavailable: true }

export const longCommuteRule: AnomalyRule = {
  key: 'long-commute',
  label: 'Long-commute detachments',
  classification: 'deployment',

  async compute(): Promise<AnomalyResult> {
    // Same single fetch the Travel tab uses (2 paged reads, ~2k rows), minus the
    // profiles join (lastConfirmedAt is irrelevant here). ctx.supabase is
    // deliberately unused: loadTravelRows owns its own request-scoped client and
    // grading pipeline — reimplementing it here against the shared client would
    // fork the grade logic.
    let rows: Awaited<ReturnType<typeof loadTravelRows>>['rows']
    try {
      ({ rows } = await loadTravelRows({}, { includeLastConfirmed: false }))
    } catch {
      return UNAVAILABLE
    }
    const flagged = aggregateTravelByDetachment(rows.map((r) => ({
      grade: r.grade,
      effectiveMinutes: r.effectiveMinutes,
      verification: r.verification,
      detachmentId: r.detachmentId,
      detachmentName: r.detachmentName,
      transportModes: r.transportModes,
      computedSource: r.computedSource,
      routablePrecise: r.hasHomeCoords && r.hasDetachmentCoords
        && PRECISE_PRECISIONS.has(r.homePrecision ?? ''),
    })))
      .filter((e) => isLongCommuteSite(e.medianMinutes, e.guardCount))

    const items = flagged.map((e) => ({
      id: e.detachmentId,
      name: e.detachmentName,
      subText: `median ${formatMinutes(e.medianMinutes)} one-way · ${e.guardCount} graded · ${e.longSharePct}% E–F`,
      href: `/dashboard/admin/deployment/accessibility?tab=travel&detachment=${e.detachmentId}`,
      mapHref: `/dashboard/admin/clients/detachments?view=map&lens=travel&focus=${e.detachmentId}`,
      severity: (e.medianMinutes ?? 0) > 240 ? ('danger' as const) : ('warn' as const),
    }))

    return {
      ...BASE,
      count: items.length,
      severity: items.some((i) => i.severity === 'danger') ? 'danger' : items.length > 0 ? 'warn' : 'ok',
      items,
      subtitle: `median > ${formatMinutes(THRESHOLDS.longCommuteMedianMinutes)} across ≥ ${THRESHOLDS.longCommuteMinGuards} graded guards`,
      subtitleTone: items.length > 0 ? 'danger' : 'info',
    }
  },
}
