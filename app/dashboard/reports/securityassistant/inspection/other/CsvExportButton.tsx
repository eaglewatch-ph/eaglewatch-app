'use client'

import type { Row } from './OtherActivitiesDashboard'
import { CATEGORY_LABEL } from '@/lib/sa-other/format'
import { computeDurationMins } from '@/lib/sa-other/duration'
import { download } from '@/lib/share-or-download'
import { escapeCsvCell } from '@/lib/csv'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

function durationMins(r: Row): number {
  if (r.time_spent_mins != null) return r.time_spent_mins
  return computeDurationMins(r)
}

function gapMinutes(currentIso: string, prevIso: string | null): string {
  if (!prevIso) return ''
  return String(Math.round((Date.parse(currentIso) - Date.parse(prevIso)) / 60_000))
}

export default function CsvExportButton({ records }: { records: Row[] }) {
  function handleExport() {
    const header = [
      'Activity Date', 'End Date', 'Date/Time Submitted', 'SA', 'Category',
      'Since Last Activity (min)', 'Detachment', 'Time Start', 'Time End',
      'Est. Travel (min)', 'Est. Spent (min)', 'Form Delay (min)',
      'Description', 'Findings', 'Lat', 'Lng',
    ]
    const csv = [header, ...records.map((r) => [
      r.activity_date,
      r.end_date,
      formatPhtDateTime(r.created_at, 'medium', { hour12: false }),
      r.employees?.full_name ?? '',
      CATEGORY_LABEL[r.category] ?? r.category,
      gapMinutes(r.created_at, r.previous_activity_at),
      r.detachments?.name ?? '',
      r.time_in,
      r.time_out,
      String(r.travel_time_mins ?? ''),
      String(r.time_spent_mins ?? durationMins(r)),
      String(r.actual_time_spent_mins ?? ''),
      r.description ?? '',
      r.findings ?? '',
      String(r.latitude ?? ''),
      String(r.longitude ?? ''),
    ])]
      .map((row) => row.map((c) => escapeCsvCell(c)).join(','))
      .join('\n')
    const blob = new Blob([csv], { type: 'text/csv' })
    download(blob, `sa-other-activities-${todayPHT()}.csv`)
  }

  return (
    <button
      onClick={handleExport}
      disabled={records.length === 0}
      className={`text-sm border border-gray-300 rounded-lg px-3 py-2 bg-white hover:bg-gray-50 text-gray-700 disabled:opacity-50 ${TAP_ALWAYS}`}
    >
      Export this page (CSV)
    </button>
  )
}
