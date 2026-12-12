// app/dashboard/reports/securityassistant/payroll/PickerBar.tsx
'use client'

import { useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'

type Period = { id: string; period_code: string; start_date: string; end_date: string }
type SA = { id: string; full_name: string }

export default function PickerBar({ periods, saList, periodId, saId, showSaPicker }: {
  periods: Period[]
  saList: SA[]
  periodId: string
  saId: string
  showSaPicker: boolean
}) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  // Native <select> needs the HEIGHT-based TAP_SELECT_* constant, not a min-h
  // one — this page has no layout switch (page.tsx already reads TAP_ALWAYS
  // for its own buttons/links), so the select stays 44px at every width.
  const selectCls =
    `border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60 ${TAP_SELECT_ALWAYS}`

  function navigate(nextPeriod: string, nextSa: string) {
    const params = new URLSearchParams({ period: nextPeriod })
    if (showSaPicker) params.set('sa', nextSa)
    startTransition(() => {
      router.push(`/dashboard/reports/securityassistant/payroll?${params.toString()}`)
    })
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="sr-only" htmlFor="payroll-period">Payroll period</label>
      <select
        id="payroll-period"
        value={periodId}
        disabled={isPending}
        onChange={(e) => navigate(e.target.value, saId)}
        className={selectCls}
      >
        {periods.map((p) => (
          <option key={p.id} value={p.id}>
            {p.period_code} ({p.start_date} → {p.end_date})
          </option>
        ))}
      </select>
      {showSaPicker && (
        <>
          <label className="sr-only" htmlFor="payroll-sa">Security Assistant</label>
          <select
            id="payroll-sa"
            value={saId}
            disabled={isPending}
            onChange={(e) => navigate(periodId, e.target.value)}
            className={selectCls}
          >
            {saList.map((s) => (
              <option key={s.id} value={s.id}>{s.full_name}</option>
            ))}
          </select>
        </>
      )}
      {isPending && <span className="text-xs text-gray-400">Loading…</span>}
    </div>
  )
}
