// Pure (server-safe, no DB deps) helpers for computing unmanned-post gaps.
//
// "Unmanned" = a (detachment, work_date, shift) where the authorized headcount
// from IDOF exceeds the present headcount from DTR. The page loader feeds
// IDOF rows + a {key → present-count} map + the date range; this helper
// returns one GapRow per (det, date, shift) where authorized > present.
//
// The DOW-based IDOF aggregation matches the legacy behaviour in
// app/dashboard/admin/manhour/manpower-deviation/page.tsx — intentionally
// simpler than authorizedGdsForDate() (no augmentation overlay).
// If we later upgrade this surface to use authorizedGdsForDate, both the
// legacy stacked view and the new ?type=unmanned view should change together.

import { eachDayPHT } from '@/lib/datetime/pht'

export type IdofRow = {
  detachment_id: string
  request_type: 'increase' | 'decrease'
  start_date: string | null
  end_date: string | null
} & Record<
  `${'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat'}_${'ds' | 'ns'}_count`,
  number | null
>

export type GapRow = {
  detachmentId: string
  workDate: string          // yyyy-mm-dd
  shift: 'DS' | 'NS'
  expectedCount: number     // authorized
  actualCount: number       // present
}

const DS_DOW_KEYS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
const NS_DOW_KEYS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const

export function expandDateRange(start: string, end: string): string[] {
  return eachDayPHT(start, end)
}

export function computeUnmannedGaps(args: {
  visibleDetachmentIds: string[]
  idofs: IdofRow[]
  /** Key shape: `${detachmentId}|${date}|${shift}` → present count. */
  presentByKey: Map<string, number>
  dates: string[]
}): GapRow[] {
  const { visibleDetachmentIds, idofs, presentByKey, dates } = args
  const gaps: GapRow[] = []

  for (const detId of visibleDetachmentIds) {
    for (const date of dates) {
      const dow = new Date(date + 'T12:00:00Z').getUTCDay()
      const dsKey = DS_DOW_KEYS[dow]
      const nsKey = NS_DOW_KEYS[dow]
      let authDs = 0
      let authNs = 0
      for (const r of idofs) {
        if (r.detachment_id !== detId) continue
        if (r.start_date && date < r.start_date) continue
        if (r.end_date && date > r.end_date) continue
        const sign = r.request_type === 'increase' ? 1 : -1
        authDs += sign * Number(r[dsKey] ?? 0)
        authNs += sign * Number(r[nsKey] ?? 0)
      }
      authDs = Math.max(0, authDs)
      authNs = Math.max(0, authNs)

      if (authDs > 0) {
        const present = presentByKey.get(`${detId}|${date}|DS`) ?? 0
        if (present < authDs) {
          gaps.push({ detachmentId: detId, workDate: date, shift: 'DS', expectedCount: authDs, actualCount: present })
        }
      }
      if (authNs > 0) {
        const present = presentByKey.get(`${detId}|${date}|NS`) ?? 0
        if (present < authNs) {
          gaps.push({ detachmentId: detId, workDate: date, shift: 'NS', expectedCount: authNs, actualCount: present })
        }
      }
    }
  }

  return gaps
}

/** Stable key for (det, date, shift) — used for cross-referencing materialized
 * rows against currently-computed gaps. */
export function gapKey(detachmentId: string, workDate: string, shift: 'DS' | 'NS'): string {
  return `${detachmentId}|${workDate}|${shift}`
}
