import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import { addDaysPHT, diffDaysPHT } from '@/lib/datetime/pht'
import { getCloseoutComparison } from '@/lib/augmentation/closeout-data'

const RULE_KEY = 'augmentation-zero-dtr'
const RULE_LABEL = 'Augmentations with zero DTR mid-range'
const DRILL_HREF = '/dashboard/admin/anomalies/augmentation-zero-dtr'
const CLASSIFICATION = 'deployment' as const
const CANDIDATE_CAP = 200
// Per-report DTR reads run in bounded-concurrency batches so the loop isn't
// fully serial, without firing all N getCloseoutComparison() reads at once.
const DTR_BATCH_SIZE = 15

function unavailableResult(): AnomalyResult {
  return {
    key: RULE_KEY,
    label: RULE_LABEL,
    classification: CLASSIFICATION,
    count: 0,
    severity: 'ok',
    items: [],
    drillHref: DRILL_HREF,
    unavailable: true,
  }
}

/** Midpoint calendar date of [start, end], floor-rounded toward start.
 *  For a 1-2 day span the floored half-span is 0, so the midpoint IS the
 *  start date — such short reports read as "past midpoint" on day one by
 *  design (no grace period), NOT an off-by-one. */
export function midpointDatePHT(start: string, end: string): string {
  const halfDays = Math.floor(diffDaysPHT(start, end) / 2)
  return addDaysPHT(start, halfDays)
}

/** Split an array into contiguous chunks of at most `size` items. */
function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size))
  return out
}

// Approved augmentations (not reductions) past the midpoint of their planned
// range with ZERO matched DTR days so far — an early warning that the
// augmenting guard never showed up, surfaced before the report reaches
// closeout. Reductions plan an absence, not a presence, so they're excluded
// at the query level (report_kind = 'augmentation').
export const augmentationZeroDtrRule: AnomalyRule = {
  key: RULE_KEY,
  label: RULE_LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, today }): Promise<AnomalyResult> {
    try {
      const { data, error } = await (supabase as any)
        .from('augmentation_reports')
        .select('id, report_date, end_date')
        .eq('review_status', 'approved')
        .eq('report_kind', 'augmentation')
        .is('completed_at', null)
        .order('report_date', { ascending: true })
        .limit(CANDIDATE_CAP)

      if (error) return unavailableResult()

      const rows = (data ?? []) as { id: string; report_date: string; end_date: string | null }[]

      if (rows.length === CANDIDATE_CAP) {
        console.warn('[anomalies] candidate list hit the row cap — results may be truncated', {
          ruleKey: RULE_KEY,
          cap: CANDIDATE_CAP,
        })
      }

      // Bound the per-report DTR reads to reports that have actually crossed
      // their range midpoint — no point closeout-comparing a report that just
      // started.
      const pastMidpoint = rows.filter((r) => {
        const endDate = r.end_date ?? r.report_date
        return today >= midpointDatePHT(r.report_date, endDate)
      })

      // Each getCloseoutComparison() call is a per-report DTR read (admin
      // client, throws on a missing/bad row). Run them in bounded-concurrency
      // batches (parallel, not serial) and isolate EACH candidate in its own
      // try/catch — one bad report is logged + skipped, never blanks the whole
      // rule. The outer try/catch remains only as the final net for the
      // initial candidate query. (Precedent: lib/augmentation/autocomplete.ts.)
      const items: AnomalyItem[] = []
      for (const batch of chunk(pastMidpoint, DTR_BATCH_SIZE)) {
        const results = await Promise.all(
          batch.map(async (r): Promise<AnomalyItem | null> => {
            try {
              const result = await getCloseoutComparison(r.id)
              // Defensive — query already excludes reductions.
              if (result.isReduction) return null
              if (result.comparison.matchedCount !== 0) return null
              return {
                id: r.id,
                name: result.report.detachmentName ?? '(unknown detachment)',
                subText: `${result.guardName ?? 'guard'} · 0 of ${result.comparison.plannedCount} planned days`,
                href: `/dashboard/admin/clients/idof/augmentation?det=${result.report.detachmentId}&kind=augmentation`,
                severity: 'warn',
              }
            } catch (e) {
              console.warn('[anomalies] closeout read failed', { ruleKey: RULE_KEY, reportId: r.id, error: e })
              return null
            }
          }),
        )
        for (const item of results) {
          if (item) items.push(item)
        }
      }

      const count = items.length
      return {
        key: RULE_KEY,
        label: RULE_LABEL,
        classification: CLASSIFICATION,
        count,
        severity: count > 0 ? 'warn' : 'ok',
        items,
        drillHref: DRILL_HREF,
        subtitle: count > 0 ? 'Guard may not have reported — verify before closeout' : undefined,
      }
    } catch {
      return unavailableResult()
    }
  },
}
