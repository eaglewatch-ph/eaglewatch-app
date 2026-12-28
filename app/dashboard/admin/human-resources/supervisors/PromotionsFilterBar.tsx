'use client'
import { useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useUrlDraft } from '@/lib/use-url-draft'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type Filters = { q: string; from: string; to: string }

const filtersIn = (sp: Pick<URLSearchParams, 'get'>): Filters => ({ q: sp.get('q') ?? '', from: sp.get('from') ?? '', to: sp.get('to') ?? '' })
const keyOf = (f: Filters) => JSON.stringify([f.q, f.from, f.to])

export default function PromotionsFilterBar() {
  const sp = useSearchParams()
  const { readParams, writeParams } = useUrlParams()
  const urlFilters = filtersIn(sp)
  const [from, setFrom] = useState(urlFilters.from)
  const [to, setTo] = useState(urlFilters.to)
  const url = sp.toString()
  const sent = useRef(keyOf(urlFilters)) // the filters this bar last wrote or took from the URL

  function push(next: Filters) {
    writeParams((params) => {
      params.set('view', 'promotions')
      for (const [k, v] of Object.entries(next)) {
        if (v.trim()) params.set(k, v.trim()); else params.delete(k)
      }
      params.delete('page') // any filter change resets to page 1
      sent.current = keyOf(filtersIn(params))
    }, { push: true })
  }

  // The shared draft hook, so Export CSV can write a search still inside the debounce.
  const search = useUrlDraft(urlFilters.q, (q) => push({ q, from, to }), { debounceMs: 400 })

  // Puts the controls on `next` and drops a search still waiting.
  function adopt(next: Filters) {
    sent.current = keyOf(next)
    search.markCommitted(next.q)
    search.setDraft(next.q)
    setFrom(next.from)
    setTo(next.to)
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
    const next = { q: search.draft, from, to, ...update }
    setFrom(next.from)
    setTo(next.to)
    search.setDraft(next.q)
    search.markCommitted(next.q) // this write carries the typed search too
    push(next)
  }

  return (
    <div className="flex flex-wrap items-end gap-3 mb-3">
      <div className="flex flex-col gap-1">
        <Label htmlFor="filter-from" className="text-xs text-muted-foreground">From</Label>
        <Input
          id="filter-from"
          type="date"
          value={from}
          onChange={(e) => change({ from: e.target.value })}
          className={cn(TAP_MD, 'text-base md:text-sm')}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="filter-to" className="text-xs text-muted-foreground">To</Label>
        <Input
          id="filter-to"
          type="date"
          value={to}
          onChange={(e) => change({ to: e.target.value })}
          className={cn(TAP_MD, 'text-base md:text-sm')}
        />
      </div>
      <div className="flex w-full flex-col gap-1 md:w-auto">
        <Label htmlFor="filter-search" className="text-xs text-muted-foreground">Search</Label>
        <Input
          id="filter-search"
          type="text"
          value={search.draft}
          onChange={(e) => search.setDraft(e.target.value)}
          placeholder="person, guard code, or detachment"
          className={cn(TAP_MD, 'w-full text-base md:w-64 md:text-sm')}
        />
      </div>
      {(from || to || search.draft) && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => change({ q: '', from: '', to: '' })}
          className={TAP_MD}
        >
          Clear
        </Button>
      )}
    </div>
  )
}
