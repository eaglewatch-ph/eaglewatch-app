'use client'
import { useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { EMPLOYEE_INACTIVE_STATUSES, isPermanentOutStatus } from '@/lib/employee-statuses'
import { STATUS_LABELS } from '@/lib/employees'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

const SELECT_CLASS = cn(TAP_SELECT_MD, 'rounded-md border border-input bg-background px-2 text-base md:text-sm text-foreground')

type Filters = { q: string; status: string; sort: string }

export default function PermanentOutFilterBar() {
  const sp = useSearchParams()
  const { writeParams } = useUrlParams()
  const urlStatus = sp.get('status')
  const [filters, setFilters] = useState<Filters>({
    q: sp.get('q') ?? '',
    status: urlStatus && isPermanentOutStatus(urlStatus) ? urlStatus : '',
    sort: sp.get('sort') === 'name' ? 'name' : '',
  })
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  function push(next: Filters) {
    clearTimeout(timer.current) // this write carries the typed search too
    writeParams((params) => {
      params.set('view', 'permanent_out')
      for (const [k, v] of Object.entries(next)) {
        if (v.trim()) params.set(k, v.trim()); else params.delete(k)
      }
      params.delete('page') // any filter change resets to page 1
    }, { push: true })
  }

  function change(update: Partial<Filters>) {
    const next = { ...filters, ...update }
    setFilters(next)
    push(next)
  }

  function search(q: string) {
    const next = { ...filters, q }
    setFilters(next)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => push(next), 400)
  }

  return (
    <div className="flex flex-wrap items-end gap-3 mb-3">
      <div className="flex flex-col gap-1">
        <Label htmlFor="po-search" className="text-xs text-muted-foreground">Search</Label>
        <Input
          id="po-search"
          type="search"
          value={filters.q}
          onChange={(e) => search(e.target.value)}
          placeholder="name, guard code, or detachment"
          className={cn(TAP_MD, 'w-64 text-base md:text-sm')}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="po-status" className="text-xs text-muted-foreground">Status</Label>
        <select id="po-status" value={filters.status} onChange={(e) => change({ status: e.target.value })} className={SELECT_CLASS}>
          <option value="">All statuses</option>
          {EMPLOYEE_INACTIVE_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABELS[s]}</option>)}
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="po-sort" className="text-xs text-muted-foreground">Sort</Label>
        <select id="po-sort" value={filters.sort} onChange={(e) => change({ sort: e.target.value })} className={SELECT_CLASS}>
          <option value="">Date out: newest first</option>
          <option value="name">Name: A to Z</option>
        </select>
      </div>
      {(filters.q || filters.status || filters.sort) && (
        <Button type="button" variant="ghost" size="sm" onClick={() => change({ q: '', status: '', sort: '' })} className={TAP_MD}>
          Clear
        </Button>
      )}
    </div>
  )
}
