'use client'
import { useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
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

function filtersIn(sp: Pick<URLSearchParams, 'get'>): Filters {
  const status = sp.get('status')
  return { q: sp.get('q') ?? '', status: status && isPermanentOutStatus(status) ? status : '', sort: sp.get('sort') === 'name' ? 'name' : '' }
}
const keyOf = (f: Filters) => JSON.stringify([f.q, f.status, f.sort])

export default function PermanentOutFilterBar() {
  const sp = useSearchParams()
  const { readParams, writeParams } = useUrlParams()
  const urlFilters = filtersIn(sp)
  const [status, setStatus] = useState<string>(urlFilters.status)
  const [sort, setSort] = useState(urlFilters.sort)
  const url = sp.toString()
  const sent = useRef(keyOf(urlFilters)) // the filters this bar last wrote or took from the URL

  function push(next: Filters) {
    writeParams((params) => {
      params.set('view', 'permanent_out')
      for (const [k, v] of Object.entries(next)) {
        if (v.trim()) params.set(k, v.trim()); else params.delete(k)
      }
      params.delete('page') // any filter change resets to page 1
      sent.current = keyOf(filtersIn(params))
    }, { push: true })
  }

  const search = useUrlDraft(urlFilters.q, (q) => push({ q, status, sort }), { debounceMs: 400 })

  // Puts the controls on `next` and drops a search still waiting.
  function adopt(next: Filters) {
    sent.current = keyOf(next)
    search.markCommitted(next.q)
    search.setDraft(next.q)
    setStatus(next.status)
    setSort(next.sort)
  }

  // Back / Forward drops a waiting search even when the filters stay the same; a link fires no popstate.
  const adoptRef = useRef(adopt)
  adoptRef.current = adopt
  useEffect(() => {
    const onPopState = () => adoptRef.current(filtersIn(new URLSearchParams(window.location.search)))
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  // Follow an outside change (the tab link, Clear filters). Where the URL is heading is this URL, or a newer write still
  // loading: while it carries the filters this bar sent, its own write or a direction or page link landed, so newer
  // typing and picks stay. Clear filters replaces that write, also when it lands on an older one.
  useEffect(() => {
    if (keyOf(filtersIn(readParams())) !== sent.current) adopt(filtersIn(sp))
  // eslint-disable-next-line react-hooks/exhaustive-deps -- URL changes only: a fresh pick must not be reverted before it lands
  }, [url])

  function change(update: Partial<Filters>) {
    const next = { q: search.draft, status, sort, ...update }
    setStatus(next.status)
    setSort(next.sort)
    search.setDraft(next.q)
    search.markCommitted(next.q) // this write carries the typed search too
    push(next)
  }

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
