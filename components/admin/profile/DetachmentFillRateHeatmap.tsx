// components/admin/profile/DetachmentFillRateHeatmap.tsx
//
// V4 from the brainstorm: cell-per-day colored by daily fill-rate for
// the detachment. Fill-rate = actual_present / required (required is
// the authorized GD count from IDOFs per
// `app/dashboard/admin/master-lists/stores/duty-utils.ts:authorizedGdsForDate`).
//
// Color buckets:
//   - green  ≥95%
//   - amber  80–94%
//   - red    <80%
//
// Days with required=0 (no IDOF coverage for that date) are skipped —
// they'd render as 100%/red/whatever depending on noise. Future-dated
// cells are also skipped by the parent query so partial-year detachments
// don't get false-red tails.

import CalendarGrid from '@/components/admin/queue-page/CalendarGrid'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export type FillRateRow = { dateIso: string; required: number; actual: number }

type Props = {
  detachmentName: string
  year: number
  rows: FillRateRow[]
}

function toneFor(rate: number): string {
  if (rate >= 0.95) return 'bg-green-400'
  if (rate >= 0.80) return 'bg-amber-300'
  return 'bg-red-400'
}

export default function DetachmentFillRateHeatmap({ detachmentName, year, rows }: Props) {
  const monthRows = Array.from({ length: 12 }, (_, i) => ({
    id: `${year}-${String(i + 1).padStart(2, '0')}`,
    label: new Date(Date.UTC(year, i, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }),
  }))
  const dayCols = Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0'))

  const todayIsoFull = getRequestTodayPHT()
  const todayKey = todayIsoFull.startsWith(String(year)) ? todayIsoFull.slice(-2) : '00'

  const bars = rows
    .filter((r) => r.required > 0)
    .map((r) => {
      const rate = r.actual / r.required
      return {
        rowId: r.dateIso.slice(0, 7),
        startIso: r.dateIso.slice(-2),
        endIso: r.dateIso.slice(-2),
        label: `${detachmentName} · ${r.dateIso} · ${r.actual}/${r.required} (${Math.round(rate * 100)}%)`,
        toneClass: toneFor(rate),
      }
    })

  return (
    <div className="space-y-2">
      <CalendarGrid rowAxis="months" rows={monthRows} days={dayCols} bars={bars} todayIso={todayKey} />
      <div className="flex flex-wrap gap-3 text-xs text-gray-500">
        <span className="inline-flex items-center gap-1"><span className="inline-block w-3 h-3 rounded-sm bg-green-400" />≥95%</span>
        <span className="inline-flex items-center gap-1"><span className="inline-block w-3 h-3 rounded-sm bg-amber-300" />80–94%</span>
        <span className="inline-flex items-center gap-1"><span className="inline-block w-3 h-3 rounded-sm bg-red-400" />&lt;80%</span>
      </div>
    </div>
  )
}
