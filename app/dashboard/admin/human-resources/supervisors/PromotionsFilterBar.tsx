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

export default function PromotionsFilterBar() {
  const sp = useSearchParams()
  const { writeParams } = useUrlParams()
  const urlQ = sp.get('q') ?? ''
  const urlFrom = sp.get('from') ?? ''
  const urlTo = sp.get('to') ?? ''
  const [from, setFrom] = useState(urlFrom)
  const [to, setTo] = useState(urlTo)
  const url = sp.toString()
  const filters = JSON.stringify([urlQ, urlFrom, urlTo])
  const landed = useRef(filters) // the filters of the last URL that landed
  const written = useRef<string[]>([]) // filters this bar wrote that have not landed yet, oldest first

  function push(next: Filters) {
    writeParams((params) => {
      const before = params.toString()
      params.set('view', 'promotions')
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

  // The shared draft hook, so Export CSV can write a search still inside the debounce.
  const search = useUrlDraft(urlQ, (q) => push({ q, from, to }), { debounceMs: 400 })

  // Follow Back, the tab link and Clear filters: filters this bar did not write came from outside, so a search still
  // waiting is stale. Its own write landing, also inside a link's URL, changes nothing here (a date still being typed
  // stays), and drops it and every older one from the list. A direction or page link leaves the filters as they were.
  useEffect(() => {
    const unchanged = landed.current === filters
    landed.current = filters
    const own = written.current.lastIndexOf(filters) // the newest: none with these filters may stay listed
    if (own >= 0) {
      written.current.splice(0, own + 1)
      return
    }
    // With a write still waiting, unchanged filters mean something else replaced it (Clear filters).
    if (unchanged && !written.current.length) return
    written.current = []
    search.markCommitted(urlQ)
    search.setDraft(urlQ)
    setFrom(urlFrom)
    setTo(urlTo)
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
