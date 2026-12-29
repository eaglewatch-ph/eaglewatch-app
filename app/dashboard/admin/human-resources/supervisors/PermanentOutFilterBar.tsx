'use client'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { EMPLOYEE_INACTIVE_STATUSES, isPermanentOutStatus } from '@/lib/employee-statuses'
import { STATUS_LABELS } from '@/lib/employees'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { useFilterBar } from './use-filter-bar'

const SELECT_CLASS = cn(TAP_SELECT_MD, 'rounded-md border border-input bg-background px-2 text-base md:text-sm text-foreground')

type Filters = { q: string; status: string; sort: string }

function filtersIn(sp: Pick<URLSearchParams, 'get'>): Filters {
  const status = sp.get('status')
  return { q: sp.get('q') ?? '', status: status && isPermanentOutStatus(status) ? status : '', sort: sp.get('sort') === 'name' ? 'name' : '' }
}

export default function PermanentOutFilterBar() {
  const { picks, search, change } = useFilterBar({ view: 'permanent_out', filtersIn })
  const { status, sort } = picks

  return (
    <div className="flex w-full flex-wrap items-end gap-3 mb-3 md:w-auto">
      <div className="flex w-full flex-col gap-1 md:w-auto">
        <Label htmlFor="po-search" className="text-xs text-muted-foreground">Search</Label>
        <Input
          id="po-search"
          type="search"
          value={search.draft}
          onChange={(e) => search.setDraft(e.target.value)}
          placeholder="name, guard code, or detachment"
          className={cn(TAP_MD, 'w-full text-base md:w-64 md:text-sm')}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="po-status" className="text-xs text-muted-foreground">Status</Label>
        <select id="po-status" value={status} onChange={(e) => change({ status: e.target.value })} className={SELECT_CLASS}>
          <option value="">All statuses</option>
          {EMPLOYEE_INACTIVE_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABELS[s]}</option>)}
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="po-sort" className="text-xs text-muted-foreground">Sort</Label>
        <select id="po-sort" value={sort} onChange={(e) => change({ sort: e.target.value })} className={SELECT_CLASS}>
          <option value="">Date out: newest first</option>
          <option value="name">Name: A to Z</option>
        </select>
      </div>
      {(search.draft || status || sort) && (
        <Button type="button" variant="ghost" size="sm" onClick={() => change({ q: '', status: '', sort: '' })} className={TAP_MD}>
          Clear
        </Button>
      )}
    </div>
  )
}
