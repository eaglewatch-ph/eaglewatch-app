'use client'

import { useId } from 'react'
import { Button } from '@/components/ui/button'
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
  const sortId = useId()
  const cityId = useId()

  function pushParam(key: string, value: string) {
    writeParams((sp) => {
      if (value) sp.set(key, value)
      else sp.delete(key)
      sp.delete('page')
    })
  }

  const selectCls = cn('rounded-md border border-input bg-background px-2.5 text-base md:text-sm', TAP_SELECT_MD)

  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
      <div className="flex items-center gap-2">
        <label htmlFor={sortId} className="text-xs font-medium text-muted-foreground">Sort</label>
        <select
          id={sortId}
          value={initial.sort ?? 'asc'}
          onChange={(e) => pushParam('sort', e.target.value === 'asc' ? '' : e.target.value)}
          className={selectCls}
        >
          {SORT_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>

      <div className="flex items-center gap-2">
        <label htmlFor={cityId} className="text-xs font-medium text-muted-foreground">City</label>
        <select
          id={cityId}
          value={initial.city ?? ''}
          onChange={(e) => pushParam('city', e.target.value)}
          className={selectCls}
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
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            writeParams((sp) => {
              sp.delete('city')
              sp.delete('sort')
              sp.delete('page')
            })
          }}
          className={TAP_MD}
        >
          Reset sort &amp; city
        </Button>
      )}
    </div>
  )
}
