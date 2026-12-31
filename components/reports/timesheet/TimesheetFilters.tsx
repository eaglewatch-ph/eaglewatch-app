'use client'

// The filters of the list, the status chips with their counts, the gap line and what the list is showing.
import { useRef } from 'react'
import { Check } from 'lucide-react'
import FilterBar from '@/components/admin/queue-page/FilterBar'
import SearchableSelect from '@/components/SearchableSelect'
import { Button } from '@/components/ui/button'
import {
  AREAS, chipTotals, groupOptions, STATUS_FILTERS, STATUS_LABELS, STORE_TYPES, TYPE_LABELS, type Filters, type ListStore,
} from '@/lib/timesheet/filters'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const SELECT = cn(TAP_SELECT_MD, 'w-full rounded-md border bg-card px-2 text-base md:w-auto md:text-sm')

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export default function TimesheetFilters({ filters, seesAll, saOptions, stores, shown, onShow, onGo }: {
  filters: Filters
  seesAll: boolean
  saOptions: { id: string; name: string }[]
  stores: ListStore[]
  shown: number
  onShow: (patch: Partial<Filters>) => void
  onGo: (patch: Partial<Filters>) => void
}) {
  const searchReset = useRef<(() => void) | null>(null)
  const totals = chipTotals(stores, filters)
  // A covered store has no summary: with no other kind on the list there is nothing to count or to match.
  const coverOnly = stores.length > 0 && stores.every((s) => !s.summary)
  const groups = groupOptions(stores)
  const saName = saOptions.find((s) => s.id === filters.sa)?.name
  const active = [
    saName,
    filters.area,
    filters.type && TYPE_LABELS[filters.type],
    filters.group && (groups.find((g) => g.value === filters.group)?.label ?? filters.group),
    filters.hand && 'Has days set by hand',
  ].filter((x): x is string => !!x)
  const named = [...active, filters.status && STATUS_LABELS[filters.status], filters.q && `search “${filters.q}”`].filter(Boolean)

  const clear = () => {
    searchReset.current?.()
    const cleared = { area: null, type: null, group: null, hand: false, status: null, q: '' }
    if (filters.sa) onGo({ ...cleared, sa: null })
    else onShow(cleared)
  }

  return (
    <div className="space-y-3">
      <FilterBar
        search={{ placeholder: 'Search store or guard', defaultValue: filters.q }}
        searchValue={filters.q}
        onSearchChange={(q) => onShow({ q })}
        searchResetRef={searchReset}
        detachmentId={null}
        onDetachmentChange={() => {}}
        activeFilterCount={active.length}
        extraSlots={
          <>
            {seesAll && (
              <select aria-label="Security Assistant" className={SELECT} value={filters.sa ?? ''} onChange={(e) => onGo({ sa: e.target.value || null })}>
                <option value="">All SAs</option>
                {saOptions.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            )}
            <select aria-label="Area" className={SELECT} value={filters.area ?? ''} onChange={(e) => onShow({ area: (e.target.value || null) as Filters['area'] })}>
              <option value="">All areas</option>
              {AREAS.map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
            <select aria-label="Type" className={SELECT} value={filters.type ?? ''} onChange={(e) => onShow({ type: (e.target.value || null) as Filters['type'] })}>
              <option value="">All types</option>
              {STORE_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABELS[t]}</option>)}
            </select>
            <SearchableSelect
              ariaLabel="Store group"
              className="w-full md:w-56"
              placeholder="All store groups"
              value={filters.group ?? ''}
              onChange={(group) => onShow({ group: group || null })}
              options={[{ value: '', label: 'All store groups' }, ...groups]}
            />
            {!coverOnly && (
              <Button
                type="button"
                variant="outline"
                aria-pressed={filters.hand}
                className={cn(TAP_MD, filters.hand && 'border-foreground bg-muted font-semibold')}
                onClick={() => onShow({ hand: !filters.hand })}
              >
                {filters.hand && <Check aria-hidden="true" />}
                Has days set by hand
              </Button>
            )}
          </>
        }
      />

      {!coverOnly && (
        <>
          <div role="group" aria-label="Status" className="flex flex-wrap gap-2">
            {[null, ...STATUS_FILTERS].map((status) => {
              const on = filters.status === status
              return (
                <Button
                  key={status ?? 'all'}
                  type="button"
                  variant="outline"
                  aria-pressed={on}
                  className={cn(TAP_MD, on && 'border-foreground bg-muted font-semibold')}
                  onClick={() => onShow({ status })}
                >
                  {on && <Check aria-hidden="true" />}
                  {status ? STATUS_LABELS[status] : 'All'} <span className="text-muted-foreground">{status ? totals[status] : totals.all}</span>
                  <span className="sr-only">stores</span>
                </Button>
              )
            })}
          </div>

          <p className="text-sm text-muted-foreground">
            {count(totals.missing, 'day', 'days')} with nothing on record, {count(totals.decide, 'day', 'days')} to decide,{' '}
            {count(totals.silentGuards, 'guard', 'guards')} with no sound-off.
          </p>
        </>
      )}

      <p className="flex flex-wrap items-center gap-2 text-sm">
        <span>
          {count(shown, 'store', 'stores')} shown.{named.length > 0 && ` Filtered by ${named.join(', ')}.`}
        </span>
        {named.length > 0 && (
          <Button type="button" variant="outline" className={TAP_MD} onClick={clear}>Clear filters</Button>
        )}
      </p>
    </div>
  )
}
