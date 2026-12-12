'use client'

import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_SELECT_MD, TAP_MD } from '@/lib/ui/tap-target'

export type SupervisorsSortKey = 'asc' | 'desc'

const SORT_OPTIONS: { value: SupervisorsSortKey; label: string }[] = [
  { value: 'asc',  label: 'A–Z (by City → Detachment)' },
  { value: 'desc', label: 'Z–A (by City → Detachment)' },
]

export default function SupervisorsToolbar({
  cities,
  initial,
}: {
  cities: string[]
  initial: { city?: string; sort?: string }
}) {
  const { writeParams } = useUrlParams()

  function pushParam(key: string, value: string) {
    writeParams((sp) => {
      if (value) sp.set(key, value)
      else sp.delete(key)
      sp.delete('page')
    })
  }

  const selectCls = cn(
    'text-base md:text-sm rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-slate-700 ' +
    'focus:outline-none focus:ring-2 focus:ring-blue-400 hover:border-slate-400 transition-colors',
    TAP_SELECT_MD,
  )

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 mt-3">
      <div className="flex items-center gap-1.5">
        <label className="text-xs uppercase tracking-wide font-semibold text-slate-500">Sort</label>
        <select
          value={initial.sort ?? 'asc'}
          onChange={(e) => pushParam('sort', e.target.value === 'asc' ? '' : e.target.value)}
          className={selectCls}
          aria-label="Sort supervisors"
        >
          {SORT_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>

      <div className="flex items-center gap-1.5">
        <label className="text-xs uppercase tracking-wide font-semibold text-slate-500">City</label>
        <select
          value={initial.city ?? ''}
          onChange={(e) => pushParam('city', e.target.value)}
          className={selectCls}
          aria-label="Filter by city"
        >
          <option value="">All cities</option>
          {cities.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </div>

      {(initial.city || (initial.sort && initial.sort !== 'asc')) && (
        <button
          type="button"
          onClick={() => {
            writeParams((sp) => {
              sp.delete('city')
              sp.delete('sort')
              sp.delete('page')
            })
          }}
          className={cn(TAP_MD, 'text-xs text-slate-500 hover:text-slate-800 underline-offset-2 hover:underline')}
        >
          Reset sort &amp; city
        </button>
      )}
    </div>
  )
}
