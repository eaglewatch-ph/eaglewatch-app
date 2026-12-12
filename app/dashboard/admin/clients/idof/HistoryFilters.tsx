'use client'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import type { FilterChip, HistoryFilters as HistoryFiltersType } from '@/lib/idof/history-filters'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import SearchableSelect from '@/components/SearchableSelect'

type Opt = { id: string; name: string }

export function HistoryFilters({
  clients,
  detachments,
  chips,
  initial,
  years,
  basePath = '/dashboard/admin/clients/idof',
}: {
  clients: Opt[]
  detachments: Opt[]
  chips: FilterChip[]
  initial: HistoryFiltersType
  years: number[]
  /** The tab this filter bar lives on. Filter URLs are pushed here, so the Waiting on Accounting tab stays on its own path (the path itself carries the waiting constraint). */
  basePath?: string
}) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [year, setYear] = useState(initial.year != null ? String(initial.year) : '')
  const [client, setClient] = useState(initial.clientId ?? '')
  const [det, setDet] = useState(initial.detachmentId ?? '')
  const [type, setType] = useState(initial.requestType ?? '')
  const [post, setPost] = useState(initial.postType ?? '')
  const [source, setSource] = useState(initial.source ?? '')
  const [flagged, setFlagged] = useState(initial.flagged)
  const [missingpt, setMissingpt] = useState(initial.missingPaperTrail)
  const [q, setQ] = useState(initial.q ?? '')

  function apply() {
    const p = new URLSearchParams()
    if (year) p.set('year', year)
    if (client) p.set('client', client)
    if (det) p.set('det', det)
    if (type) p.set('type', type)
    if (post) p.set('post', post)
    if (source) p.set('source', source)
    if (flagged) p.set('flagged', '1')
    if (missingpt) p.set('missingpt', '1')
    if (q.trim()) p.set('q', q.trim())
    const qsStr = p.toString()
    start(() => router.push(qsStr ? `${basePath}?${qsStr}` : basePath))
  }
  function clear() {
    setYear(''); setClient(''); setDet(''); setType(''); setPost(''); setSource(''); setFlagged(false); setMissingpt(false); setQ('')
    start(() => router.push(basePath))
  }

  const selBase = 'border border-gray-300 rounded-lg px-2 py-1.5 text-base md:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500'
  const fieldCls = cn(selBase, TAP_MD)
  const selectCls = cn(selBase, TAP_SELECT_MD)
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-3 mb-3">
      <div className="flex flex-wrap items-center gap-2">
        <input aria-label="Search IDOF entries" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && apply()} placeholder="Search site / remarks / IDOF #" className={cn(fieldCls, 'w-56')} />
        <select aria-label="Filter by year" value={year} onChange={(e) => setYear(e.target.value)} className={selectCls}>
          <option value="">All years</option>
          {(years.length > 0 ? years : Array.from({ length: 8 }, (_, i) => 2026 - i)).map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
        {/* Type-to-search over the same lists (detachments run to ~630 — invariant #9). */}
        <SearchableSelect ariaLabel="Filter by client" value={client} onChange={setClient} placeholder="All clients"
          options={clients.map((c) => ({ value: c.id, label: c.name }))} className="w-48" />
        <SearchableSelect ariaLabel="Filter by detachment" value={det} onChange={setDet} placeholder="All detachments"
          options={detachments.map((d) => ({ value: d.id, label: d.name }))} className="w-48" />
        <select aria-label="Filter by change type" value={type} onChange={(e) => setType(e.target.value)} className={selectCls}>
          <option value="">Increase / Decrease</option>
          <option value="increase">Increase</option>
          <option value="decrease">Decrease</option>
        </select>
        <select aria-label="Filter by post type" value={post} onChange={(e) => setPost(e.target.value)} className={selectCls}>
          <option value="">Permanent / Temporary</option>
          <option value="permanent">Permanent</option>
          <option value="temporary">Temporary</option>
        </select>
        <select aria-label="Filter by source" value={source} onChange={(e) => setSource(e.target.value)} className={selectCls}>
          <option value="">All sources</option>
          <option value="app">App</option>
          <option value="sheet">Sheet backfill</option>
        </select>
        <label className={cn(TAP_MD, 'flex items-center gap-1 text-sm')}>
          {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
          <input type="checkbox" checked={flagged} onChange={(e) => setFlagged(e.target.checked)} /> Flagged
        </label>
        <label className={cn(TAP_MD, 'flex items-center gap-1 text-sm')}>
          {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
          <input type="checkbox" checked={missingpt} onChange={(e) => setMissingpt(e.target.checked)} /> Missing paper trail
        </label>
        <button onClick={apply} disabled={pending} className={cn(TAP_MD, 'rounded-lg bg-blue-600 text-white px-3 py-1.5 text-sm disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}>Apply</button>
        <button onClick={clear} disabled={pending} className={cn(TAP_MD, 'rounded-lg border border-gray-300 px-3 py-1.5 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}>Clear</button>
      </div>
      {chips.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mt-2">
          {chips.map((c) => (
            <span key={c.key} className="inline-flex items-center rounded-full bg-gray-100 text-gray-600 px-2 py-0.5 text-[11px]">{c.label}</span>
          ))}
        </div>
      )}
    </div>
  )
}
