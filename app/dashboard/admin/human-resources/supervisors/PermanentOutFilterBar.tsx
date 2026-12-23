'use client'
import { useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { EMPLOYEE_INACTIVE_STATUSES, isPermanentOutStatus } from '@/lib/employee-statuses'
import { STATUS_LABELS } from '@/lib/employees'
import { useUrlDraft } from '@/lib/use-url-draft'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

const SELECT_CLASS = cn(TAP_SELECT_MD, 'rounded-md border border-input bg-background px-2 text-base md:text-sm text-foreground')

type Filters = { q: string; status: string; sort: string }

export default function PermanentOutFilterBar() {
  const sp = useSearchParams()
  const { writeParams } = useUrlParams()
  const urlQ = sp.get('q') ?? ''
  const rawStatus = sp.get('status')
  const urlStatus = rawStatus && isPermanentOutStatus(rawStatus) ? rawStatus : ''
  const urlSort = sp.get('sort') === 'name' ? 'name' : ''
  const [status, setStatus] = useState<string>(urlStatus)
  const [sort, setSort] = useState(urlSort)

  function push(next: Filters) {
    writeParams((params) => {
      params.set('view', 'permanent_out')
      for (const [k, v] of Object.entries(next)) {
        if (v.trim()) params.set(k, v.trim()); else params.delete(k)
      }
      params.delete('page') // any filter change resets to page 1
    }, { push: true })
  }

  const search = useUrlDraft(urlQ, (q) => push({ q, status, sort }), { debounceMs: 400 })

  // Follow Back and the tab link. Our own writes come back with these same selects and no page; anything else came from
  // outside, so a search still waiting is stale (the hook alone only notices when q itself changed).
  useEffect(() => {
    if (urlStatus !== status || urlSort !== sort || sp.has('page')) {
      search.markCommitted(urlQ)
      search.setDraft(urlQ)
    }
    setStatus(urlStatus)
    setSort(urlSort)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- URL changes only: a fresh pick must not be reverted before it lands
  }, [sp.toString()])

  function change(update: Partial<Filters>) {
    const next = { q: search.draft, status, sort, ...update }
    setStatus(next.status)
    setSort(next.sort)
    search.setDraft(next.q)
    search.markCommitted(next.q) // this write carries the typed search too
    push(next)
  }

  return (
    <div className="flex flex-wrap items-end gap-3 mb-3">
      <div className="flex flex-col gap-1">
        <Label htmlFor="po-search" className="text-xs text-muted-foreground">Search</Label>
        <Input
          id="po-search"
          type="search"
          value={search.draft}
          onChange={(e) => search.setDraft(e.target.value)}
          placeholder="name, guard code, or detachment"
          className={cn(TAP_MD, 'w-64 text-base md:text-sm')}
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
