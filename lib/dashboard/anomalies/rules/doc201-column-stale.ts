// lib/dashboard/anomalies/rules/doc201-column-stale.ts
//
// A 201 document type whose source column has been dropped by every export for
// longer than the whole-import staleness threshold.
//
// This is the same signal the doc201_import.column_stale cron sends (PR #836),
// deliberately duplicated onto the Anomalies card. The two are not redundant:
// the cron nudges at most every 7 days and lands in an inbox, so between
// nudges — and for anyone who was not on the audience list — there is nothing
// on screen saying the APE dates are three weeks stale. The card is the
// always-on version, sitting with the other data-hygiene anomalies.
//
// It reads the same helper (staleColumns) against the same threshold
// (DOC201_IMPORT_STALE_DAYS), so the card and the email can never disagree
// about whether a column is stale.

import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import type { Severity } from '../thresholds'
import { getDoc201Freshness } from '@/lib/doc201/read'
import { staleColumns, neverCarriedColumns, type Doc201Freshness } from '@/lib/doc201/freshness'
import { agoLabel } from '@/lib/doc201/freshness-labels'
import { fileDateLabel } from '@/lib/doc201/pdf/format'
import { DOC201_IMPORT_STALE_DAYS } from '@/lib/doc201/expiry'

const KEY = 'doc201-column-stale'
const LABEL = '201 columns not imported in over 21 days'
const CLASSIFICATION = 'operations' as const
// No dedicated drill page: at most three columns can ever be listed, and the
// place to actually understand it is the Overview, where the per-type chips and
// the drop-history block sit. A paginated list of three rows would be a worse
// answer than the page that shows the evidence.
const DRILL = '/dashboard/admin/deployment/expiring-files?tab=overview#freshness'

/** Pure: the stale columns as anomaly items. Split out so the wording and the
 *  severity rule are testable without a Supabase client. */
export function buildStaleColumnItems(
  freshness: Doc201Freshness,
  today: string,
  thresholdDays: number = DOC201_IMPORT_STALE_DAYS,
): AnomalyItem[] {
  return staleColumns(freshness, today, thresholdDays).map((c) => {
    const since =
      c.droppedFrom > 0
        ? ` · ${c.droppedFrom} export${c.droppedFrom === 1 ? '' : 's'} since then dropped it`
        : ''
    return {
      id: c.key,
      name: c.label,
      // Named, not just counted: "restore the APE column" is the ask, and the
      // date is what makes it concrete when someone forwards this to HR.
      subText: `Last carried by the ${fileDateLabel(c.asOf)} import — ${agoLabel(c.daysSinceCarried)}${since}`,
      href: DRILL,
      // Past the threshold at which a missing import as a WHOLE is treated as
      // stale, and unlike that case another import will not fix it. Danger.
      severity: 'danger' as const,
    }
  })
}

const EMPTY_OK: AnomalyResult = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const doc201ColumnStaleRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, today }): Promise<AnomalyResult> {
    let freshness: Doc201Freshness
    try {
      freshness = await getDoc201Freshness(supabase)
    } catch {
      return UNAVAILABLE
    }

    const items = buildStaleColumnItems(freshness, today)
    const severity: Severity = items.length > 0 ? 'danger' : 'ok'

    // Never-carried columns are reported, never alarmed — the batch window is
    // bounded, so "never" really means "not in the last 12 imports", which has
    // no date to name and no sensible "restore it" ask. Same call PR #836 made
    // for the cron; surfacing them here keeps the card from looking like it
    // missed something the Overview chips plainly show as "never".
    const never = neverCarriedColumns(freshness)
    const neverNote =
      never.length > 0
        ? `${never.map((t) => t.label).join(', ')} not present in any recent import`
        : null

    return {
      ...EMPTY_OK,
      count: items.length,
      severity,
      items,
      subtitle:
        items.length > 0
          ? `Imports are arriving — the column is missing from them, so another import will not fix it${neverNote ? ` · ${neverNote}` : ''}`
          : (neverNote ?? undefined),
      subtitleTone: items.length > 0 ? 'danger' : 'info',
    }
  },
}
