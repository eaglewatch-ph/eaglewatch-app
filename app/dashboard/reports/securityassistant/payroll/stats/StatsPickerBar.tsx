'use client'
// app/dashboard/reports/securityassistant/payroll/stats/StatsPickerBar.tsx
// Period picker for the stats page (mirrors the payroll grid PickerBar).

import { useTransition } from 'react'
import { useRouter } from 'next/navigation'
import type { StatsPeriod } from './types'
import { TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'

export default function StatsPickerBar({ periods, periodId, saId }: {
  periods: StatsPeriod[]
  periodId: string
  /** present in detail mode so period switches keep the SA context */
  saId?: string
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="sr-only" htmlFor="stats-period">Payroll period</label>
      <select
        id="stats-period"
        value={periodId}
        disabled={isPending}
        onChange={(e) => {
          const params = new URLSearchParams({ period: e.target.value })
          if (saId) params.set('sa', saId)
          startTransition(() => {
            router.push(`/dashboard/reports/securityassistant/payroll/stats?${params.toString()}`)
          })
        }}
        className={`border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60 ${TAP_SELECT_ALWAYS}`}
      >
        {periods.map((p) => (
          <option key={p.id} value={p.id}>
            {p.period_code} ({p.start_date} → {p.end_date})
          </option>
        ))}
      </select>
      {isPending && <span className="text-xs text-gray-400">Loading…</span>}
    </div>
  )
}
