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

export default function PermanentOutFilterBar() {
  const sp = useSearchParams()
  const { writeParams } = useUrlParams()
  const urlQ = sp.get('q') ?? ''
  const rawStatus = sp.get('status')
  const urlStatus = rawStatus && isPermanentOutStatus(rawStatus) ? rawStatus : ''
  const urlSort = sp.get('sort') === 'name' ? 'name' : ''
  const [status, setStatus] = useState<string>(urlStatus)
  const [sort, setSort] = useState(urlSort)
  const url = sp.toString()
  const filters = JSON.stringify([urlQ, urlStatus, urlSort])
  const landed = useRef(filters) // the filters of the last URL that landed
  const written = useRef<string[]>([]) // filters this bar wrote that have not landed yet, oldest first

  function push(next: Filters) {
    writeParams((params) => {
      const before = params.toString()
      params.set('view', 'permanent_out')
      for (const [k, v] of Object.entries(next)) {
        if (v.trim()) params.set(k, v.trim()); else params.delete(k)
      }
      params.delete('page') // any filter change resets to page 1
      const query = params.toString()
      // Back on the displayed URL: nothing newer is left to land, and listed writes would never leave. An unchanged query
      // never lands either. (`url` is current even from the debounce timer: the hook calls the latest render's push.)
      if (query === url) written.current = []
      else if (query !== before) written.current.push(JSON.stringify(Object.values(next).map((v) => v.trim())))
    }, { push: true })
  }

  const search = useUrlDraft(urlQ, (q) => push({ q, status, sort }), { debounceMs: 400 })

  // Follow Back and the tab link: filters this bar did not write came from outside, so a search still waiting is stale.
  // Its own write landing, also inside a page link's URL, changes nothing here (newer typing and picks stay), and drops
  // it and every older one from the list.
  useEffect(() => {
    const unchanged = landed.current === filters
    landed.current = filters
    const own = written.current.lastIndexOf(filters) // the newest: none with these filters may stay listed
    if (own >= 0) {
      written.current.splice(0, own + 1)
      return
    }
    // A page link leaves the filters and names a page; Back to page 1 names none. With a write still waiting,
    // unchanged filters mean something else replaced it (Clear filters).
    if (unchanged && !written.current.length && sp.has('page')) return
    written.current = []
    search.markCommitted(urlQ)
    search.setDraft(urlQ)
    setStatus(urlStatus)
    setSort(urlSort)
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
