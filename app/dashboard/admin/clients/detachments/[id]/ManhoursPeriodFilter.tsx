'use client'

import { useUrlParams } from '@/lib/use-url-params'
import { TAP_SELECT_MD } from '@/lib/ui/tap-target'

type PeriodOption = {
  id: string
  period_code: string
  start_date: string
  end_date: string
  status: string
}

export default function ManhoursPeriodFilter({
  periods,
  selectedId,
}: {
  periods: PeriodOption[]
  selectedId: string
}) {
  const { writeParams } = useUrlParams()

  function go(periodId: string) {
    writeParams((params) => {
      if (periodId) params.set('period', periodId)
      else params.delete('period')
    }, { push: true })
  }

  return (
    <div className="flex items-center gap-2 px-4 py-2 border-b border-gray-100 bg-gray-50/50">
      <label className="text-sm font-medium text-gray-700">Period Code:</label>
      <select
        defaultValue={selectedId}
        onChange={(e) => go(e.target.value)}
        className={`border border-gray-300 rounded-md px-2 py-1 text-base md:text-sm text-gray-900 ${TAP_SELECT_MD}`}
      >
        {periods.length === 0 && <option value="">— No periods —</option>}
        {periods.map((p) => (
          <option key={p.id} value={p.id}>
            {p.period_code} ({p.start_date} → {p.end_date}){p.status === 'closed' ? ' • closed' : ''}
          </option>
        ))}
      </select>
    </div>
  )
}
