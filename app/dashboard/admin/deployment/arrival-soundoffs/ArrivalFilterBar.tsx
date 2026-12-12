'use client'

// URL-driven filter bar for the admin Arrival Sound-offs dashboard. Mirrors
// AuditLogFilters: local input state → router.push on Apply (resets page to 1
// by simply omitting `page`). Receives only plain data (enabled detachments).

import { useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import {
  ARRIVAL_STATUS_SELECT_OPTIONS,
  arrivalStatusSelectValue,
  buildArrivalFilterParams,
  DEFAULT_ARRIVAL_STATUS,
} from '@/lib/deployment-soundoff/dashboard-filters'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SELECT_CLASS } from '@/components/admin/list/FilterRow'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type DetachmentOpt = { id: string; name: string }

export default function ArrivalFilterBar({ detachments }: { detachments: DetachmentOpt[] }) {
  const sp = useSearchParams()
  const { writeParams } = useUrlParams()
  const [pending, startTransition] = useTransition()

  // Absent `status` resolves to the default (Overdue); ?status=all shows "All".
  const [status, setStatus]         = useState(arrivalStatusSelectValue(sp.get('status')))
  const [detachment, setDetachment] = useState(sp.get('detachment') ?? '')
  const [from, setFrom]             = useState(sp.get('from') ?? '')
  const [to, setTo]                 = useState(sp.get('to') ?? '')

  // apply() rebuilds the query from the four filters (buildArrivalFilterParams): it keeps the chosen `sort` and `per_page`
  // and drops `page` (and anything else), so the new filter set starts on page 1 in the order the user picked.
  // writeParams hands us the CURRENT (pending-aware) query, so the rebuild is clear-then-copy on that same object
  // (snapshot the keys before deleting: mutating a URLSearchParams while iterating it skips entries).
  function apply() {
    startTransition(() => {
      writeParams((next) => {
        const built = buildArrivalFilterParams(next, { status, detachment, from, to })
        for (const k of [...next.keys()]) next.delete(k)
        built.forEach((v, k) => next.set(k, v))
      }, { push: true })
    })
  }

  function clearAll() {
    // Clearing returns to the default landing view (Overdue), not "all".
    setStatus(DEFAULT_ARRIVAL_STATUS); setDetachment(''); setFrom(''); setTo('')
    // Same treatment as apply(), minus the per_page carry-forward — clearAll has
    // never carried per_page (it navigates to the bare pathname), so a full wipe
    // reproduces that byte-identically too.
    startTransition(() => {
      writeParams((next) => {
        for (const k of [...next.keys()]) next.delete(k)
      }, { push: true })
    })
  }

  const label = 'flex min-w-0 flex-col gap-1'
  const caption = 'text-xs font-medium text-muted-foreground'
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className={cn(label, 'min-w-[160px]')}>
        <span className={caption}>Status</span>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className={cn(TAP_SELECT_MD, SELECT_CLASS)}>
          {ARRIVAL_STATUS_SELECT_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      </label>

      <label className={cn(label, 'min-w-[200px] flex-1')}>
        <span className={caption}>Detachment</span>
        <select value={detachment} onChange={(e) => setDetachment(e.target.value)} className={cn(TAP_SELECT_MD, SELECT_CLASS)}>
          <option value="">All enabled detachments</option>
          {detachments.map((d) => (
            <option key={d.id} value={d.id}>{d.name}</option>
          ))}
        </select>
      </label>

      <label className={label}>
        <span className={caption}>From</span>
        <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={TAP_MD} />
      </label>

      <label className={label}>
        <span className={caption}>To</span>
        <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={TAP_MD} />
      </label>

      <div className="flex items-center gap-2">
        <Button type="button" onClick={apply} disabled={pending} className={TAP_MD}>{pending ? 'Filtering…' : 'Filter'}</Button>
        <Button type="button" variant="ghost" onClick={clearAll} disabled={pending} className={TAP_MD}>Clear</Button>
      </div>
    </div>
  )
}
