'use client'
// components/dar/DcPortalDatePicker.tsx
//
// Lightweight date selector for the DC portal. Supervisors sometimes file
// DAR the day before (e.g. for a confirmed schedule); some file the morning
// after. Default lands on today (in PHT — page sets the param).

import { useRouter } from 'next/navigation'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

type Props = {
  workDate: string         // current date in YYYY-MM-DD
  todayPHT: string         // today in PHT, also YYYY-MM-DD
  detachmentId: string
}

const QUICK_PILLS: Array<{ label: string; offset: number }> = [
  { label: 'Yesterday', offset: -1 },
  { label: 'Today',     offset: 0 },
  { label: 'Tomorrow',  offset: +1 },
]

function shiftDate(yyyyMmDd: string, days: number): string {
  // Anchor to PHT-noon UTC to keep DOW stable across timezones (CLAUDE.md #5).
  const t = new Date(yyyyMmDd + 'T12:00:00Z').getTime()
  return new Date(t + days * 86400_000).toISOString().slice(0, 10)
}

export function DcPortalDatePicker({ workDate, todayPHT, detachmentId }: Props) {
  const router = useRouter()
  const go = (date: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return
    router.push(`/dashboard/supervisors-portal/daily-reports/${date}/dar?det=${detachmentId}`)
  }

  const isPast   = workDate < todayPHT
  const isFuture = workDate > todayPHT

  return (
    <div className="rounded-md border bg-white px-3 py-2 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <input
          type="date"
          value={workDate}
          onChange={(e) => {
            const val = e.target.value
            if (/^\d{4}-\d{2}-\d{2}$/.test(val)) go(val)
          }}
          className={`rounded border border-zinc-300 px-2 py-1 text-base md:text-sm flex-1 min-w-0 ${TAP_ALWAYS}`}
        />
        {workDate !== todayPHT && (
          <button
            type="button"
            onClick={() => go(todayPHT)}
            className={`text-xs text-blue-600 hover:underline whitespace-nowrap ${TAP_ALWAYS}`}
          >
            Reset to today
          </button>
        )}
      </div>
      <div className="flex gap-1 text-xs">
        {QUICK_PILLS.map((p) => {
          const target = shiftDate(todayPHT, p.offset)
          const isSelected = target === workDate
          return (
            <button
              key={p.label}
              type="button"
              onClick={() => go(target)}
              className={`flex-1 rounded px-2 py-1 ${TAP_ALWAYS} ${
                isSelected
                  ? 'bg-blue-100 text-blue-800 font-medium'
                  : 'bg-zinc-50 text-zinc-600 hover:bg-zinc-100'
              }`}
            >
              {p.label}
            </button>
          )
        })}
      </div>
      {isPast && (
        <p className="text-[10px] text-zinc-500">
          Past date — filings still write to that day's record.
        </p>
      )}
      {isFuture && (
        <p className="text-[10px] text-amber-700">
          Filing ahead — this will appear as the DAR for that future date.
        </p>
      )}
    </div>
  )
}
