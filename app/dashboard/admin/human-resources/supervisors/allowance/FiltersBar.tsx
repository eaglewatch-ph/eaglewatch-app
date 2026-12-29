'use client'

import { useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { parseReviewFilters, type ReviewTab } from '@/lib/allowance/review-filters'
import type { Position } from '@/lib/allowance/types'
import { useToday } from '@/lib/datetime/today-context'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { download } from '@/lib/share-or-download'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { flushPendingUrlDrafts, useUrlDraft } from '@/lib/use-url-draft'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { exportByClientCsv, exportBySupervisorCsv } from './actions'

// The URL codes parseReviewFilters reads, with their full names.
const POSITIONS: [string, Position][] = [
  ['DC', 'Detachment Commander'],
  ['ADC', 'Assistant Detachment Commander'],
  ['SPV', 'Supervisor'],
  ['SIC', 'Supervisor Reliever'],
  ['SM', 'Safety Marshal'],
  ['CCTV', 'CCTV'],
  ['SA', 'Security Assistant'],
]

/** The filters as the URL spells them; '' = off (for As of: today). */
type Filters = { q: string; client: string; city: string; position: string; nonzero: string; asOf: string }

const filtersIn = (sp: Pick<URLSearchParams, 'get'>): Filters => ({
  q: sp.get('q') ?? '',
  client: sp.get('client') ?? '',
  city: sp.get('city') ?? '',
  position: sp.get('position') ?? '',
  nonzero: sp.get('nonzero') === '0' ? '0' : '',
  asOf: sp.get('asOf') ?? '',
})
const keyOf = (f: Filters) => JSON.stringify([f.q, f.client, f.city, f.position, f.nonzero, f.asOf])

const SELECT_CLASS = cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-background px-2 py-1 text-base md:w-auto md:max-w-64 md:text-sm')

export default function FiltersBar({ tab, clients, cities, today }: {
  tab: ReviewTab
  clients: { id: string; name: string }[]
  cities: string[]
  /** The server's day when it rendered the rows: what a URL with no As of shows. */
  today: string
}) {
  const sp = useSearchParams()
  const { readParams, writeParams } = useUrlParams()
  const liveToday = useToday() // moves on at midnight; the rows on screen stay on `today`
  const urlFilters = filtersIn(sp)
  const [picks, setPicks] = useState(urlFilters)
  // What the date box holds while it is being typed; null = the date in the filters.
  const [typedDate, setTypedDate] = useState<string | null>(null)
  const [downloading, setDownloading] = useState(false)
  const url = sp.toString()
  const sent = useRef(keyOf(urlFilters)) // the filters this bar last wrote or took from the URL

  function push(next: Filters) {
    writeParams((params) => {
      params.set('view', 'allowance')
      for (const [k, v] of Object.entries(next)) {
        if (v.trim()) params.set(k, v.trim()); else params.delete(k)
      }
      params.delete('page') // any filter change resets to page 1
      sent.current = keyOf(filtersIn(params))
    }, { push: true })
  }

  // The shared draft hook, so Download CSV can write a search still inside the debounce.
  const search = useUrlDraft(urlFilters.q, (q) => push({ ...picks, q }), { debounceMs: 400 })

  // Puts the controls on `next` and drops a search still waiting.
  function adopt(next: Filters) {
    sent.current = keyOf(next)
    search.markCommitted(next.q)
    search.setDraft(next.q)
    setPicks(next)
    setTypedDate(null)
  }

  // Back / Forward drops a waiting search even when the filters stay the same; a link fires no popstate.
  const adoptRef = useRef(adopt)
  adoptRef.current = adopt
  useEffect(() => {
    const onPopState = () => adoptRef.current(filtersIn(new URLSearchParams(window.location.search)))
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  // Follow an outside change (a link, Clear filters). Where the URL is heading is this URL, or a newer write still
  // loading: while it carries the filters this bar sent, its own write or a page link landed, so newer typing and picks
  // stay. Clear filters replaces that write, also when it lands on an older one.
  useEffect(() => {
    if (keyOf(filtersIn(readParams())) !== sent.current) adopt(filtersIn(sp))
  // eslint-disable-next-line react-hooks/exhaustive-deps -- URL changes only: a fresh pick must not be reverted before it lands
  }, [url])

  function change(update: Partial<Filters>) {
    const next = { ...picks, q: search.draft, ...update }
    setPicks(next)
    search.setDraft(next.q)
    search.markCommitted(next.q) // this write carries the typed search too
    push(next)
  }

  // A date box reports every keystroke: typing a year passes through 0002, 0020 and 0202.
  function typeDate(value: string) {
    setTypedDate(value)
    if (/^\d{4}-\d{2}-\d{2}$/.test(value) && value >= '2000') change({ asOf: value === liveToday && value === today ? '' : value })
  }

  async function downloadCsv() {
    setDownloading(true)
    try {
      flushPendingUrlDrafts() // the CSV follows what the controls show, not what the page has drawn
      // filtersIn takes the first value of a repeated key, as the page and the controls do.
      const filters = { ...parseReviewFilters(filtersIn(readParams()), today), tab }
      const csv = tab === 'by-client' ? await exportByClientCsv(filters) : await exportBySupervisorCsv(filters)
      download(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `allowance-review-${tab}-${filters.asOf}.csv`)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'allowance-review:export')
      toast.error(actionFailureText(e, failedText('Download')))
    } finally {
      setDownloading(false)
    }
  }

  const bySupervisor = tab === 'by-supervisor'
  const shownDate = typedDate ?? parseReviewFilters({ asOf: picks.asOf }, today).asOf

  return (
    <div className="flex flex-wrap items-end gap-3">
      {bySupervisor && (
        <div className="flex w-full flex-col gap-1 md:w-auto">
          <Label htmlFor="allowance-search" className="text-xs text-muted-foreground">Search</Label>
          <Input
            id="allowance-search"
            type="text"
            value={search.draft}
            onChange={(e) => search.setDraft(e.target.value)}
            placeholder="person, guard code, or detachment"
            className={cn(TAP_MD, 'w-full text-base md:w-64 md:text-sm')}
          />
        </div>
      )}
      <div className="flex w-full flex-col gap-1 md:w-auto">
        <Label htmlFor="allowance-client" className="text-xs text-muted-foreground">Client</Label>
        <select id="allowance-client" value={picks.client} onChange={(e) => change({ client: e.target.value })} className={SELECT_CLASS}>
          <option value="">All clients</option>
          {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>
      <div className="flex w-full flex-col gap-1 md:w-auto">
        <Label htmlFor="allowance-city" className="text-xs text-muted-foreground">City</Label>
        <select id="allowance-city" value={picks.city} onChange={(e) => change({ city: e.target.value })} className={SELECT_CLASS}>
          <option value="">All cities</option>
          {cities.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
      </div>
      <div className="flex w-full flex-col gap-1 md:w-auto">
        <Label htmlFor="allowance-position" className="text-xs text-muted-foreground">Position</Label>
        <select id="allowance-position" value={picks.position} onChange={(e) => change({ position: e.target.value })} className={SELECT_CLASS}>
          <option value="">All positions</option>
          {POSITIONS.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="allowance-as-of" className="text-xs text-muted-foreground">As of</Label>
        <Input
          id="allowance-as-of"
          type="date"
          value={shownDate}
          onChange={(e) => typeDate(e.target.value)}
          onBlur={() => setTypedDate(null)}
          className={cn(TAP_MD, 'text-base md:text-sm')}
        />
      </div>
      <label className={cn(TAP_MD, 'inline-flex cursor-pointer items-center gap-2 text-sm')}>
        {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
        <input type="checkbox" checked={picks.nonzero !== '0'} onChange={(e) => change({ nonzero: e.target.checked ? '' : '0' })} />
        <span>Only {bySupervisor ? 'people' : 'clients'} above or below the standard</span>
      </label>
      {((bySupervisor && search.draft) || picks.client || picks.city || picks.position) && (
        <Button type="button" variant="ghost" size="sm" onClick={() => change({ q: '', client: '', city: '', position: '' })} className={TAP_MD}>
          Clear
        </Button>
      )}
      <Button type="button" variant="outline" size="sm" onClick={downloadCsv} disabled={downloading} className={cn(TAP_MD, 'ml-auto')}>
        {downloading ? 'Building…' : 'Download CSV'}
      </Button>
    </div>
  )
}
