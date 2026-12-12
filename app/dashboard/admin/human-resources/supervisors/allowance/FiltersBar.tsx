'use client'

import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import { useState, useTransition } from 'react'
import { serializeReviewFilters, type ReviewFilters } from '@/lib/allowance/review-filters'
import type { Position } from '@/lib/allowance/types'
import { exportBySupervisorCsv, exportByClientCsv } from './actions'
import { download } from '@/lib/share-or-download'
import { cn } from '@/lib/utils'
import { useToday } from '@/lib/datetime/today-context'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

interface Props {
  filters: ReviewFilters
  clients: { id: string; name: string }[]
  cities: string[]
}

export default function FiltersBar({ filters, clients, cities }: Props) {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const [, startTransition] = useTransition()
  const [downloading, setDownloading] = useState(false)
  const today = useToday()

  function apply(next: ReviewFilters) {
    const params = new URLSearchParams()
    // Preserve the host view param (`view=allowance`) so filter changes stay on
    // the Allowance tab of the Supervisors page instead of falling back to Roster.
    const view = searchParams.get('view')
    if (view) params.set('view', view)
    for (const [k, v] of Object.entries(serializeReviewFilters(next, today))) {
      params.set(k, v)
    }
    const qs = params.toString()
    startTransition(() => {
      router.push(qs ? `${pathname}?${qs}` : pathname)
    })
  }

  function update<K extends keyof ReviewFilters>(key: K, value: ReviewFilters[K]) {
    apply({ ...filters, [key]: value })
  }

  async function downloadCsv() {
    setDownloading(true)
    try {
      const csv = filters.tab === 'by-client'
        ? await exportByClientCsv(filters)
        : await exportBySupervisorCsv(filters)
      const suffix = filters.tab === 'by-client' ? 'by-client' : 'by-supervisor'
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
      download(blob, `allowance-review-${suffix}-${filters.asOf}.csv`)
    } finally {
      setDownloading(false)
    }
  }

  return (
    <div className="bg-white border border-gray-200 rounded-lg p-3 flex flex-wrap gap-3 items-end">
      <Field label="Client">
        <select
          value={filters.clientId ?? ''}
          onChange={(e) => update('clientId', e.target.value || null)}
          className={cn(TAP_SELECT_MD, 'text-base md:text-sm border border-gray-300 rounded px-2 py-1 min-w-[180px]')}
        >
          <option value="">All clients</option>
          {clients.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
      </Field>

      <Field label="City">
        <select
          value={filters.city ?? ''}
          onChange={(e) => update('city', e.target.value || null)}
          className={cn(TAP_SELECT_MD, 'text-base md:text-sm border border-gray-300 rounded px-2 py-1 min-w-[180px]')}
        >
          <option value="">All cities</option>
          {cities.map((c) => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>
      </Field>

      <Field label="Position">
        <select
          value={shortFromPosition(filters.position)}
          onChange={(e) => update('position', positionFromShort(e.target.value))}
          className={cn(TAP_SELECT_MD, 'text-base md:text-sm border border-gray-300 rounded px-2 py-1')}
        >
          <option value="">All positions</option>
          <option value="DC">DC</option>
          <option value="ADC">ADC</option>
          <option value="SPV">Supervisor</option>
          <option value="SIC">SIC Reliever</option>
          <option value="SM">Safety Marshal</option>
          <option value="CCTV">CCTV</option>
          <option value="SA">Security Assistant</option>
        </select>
      </Field>

      <Field label="As of">
        <input
          type="date"
          value={filters.asOf}
          onChange={(e) => update('asOf', e.target.value)}
          className={cn(TAP_MD, 'text-base md:text-sm border border-gray-300 rounded px-2 py-1')}
        />
      </Field>

      <label className={cn(TAP_MD, 'inline-flex items-center gap-2 text-sm text-gray-700 cursor-pointer ml-auto')}>
        {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
        <input
          type="checkbox"
          checked={filters.nonzeroOnly}
          onChange={(e) => update('nonzeroOnly', e.target.checked)}
        />
        <span>Show only non-zero Excess/Lacking</span>
      </label>

      <button
        type="button"
        onClick={downloadCsv}
        disabled={downloading}
        className={cn(TAP_MD, 'px-3 py-1.5 bg-white border border-slate-300 text-slate-700 text-xs font-medium rounded hover:bg-slate-50 disabled:opacity-50')}
      >
        {downloading ? 'Building…' : 'Download CSV'}
      </button>
    </div>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[10px] uppercase font-semibold text-gray-500 tracking-wide">{label}</span>
      {children}
    </label>
  )
}

function shortFromPosition(p: Position | null): string {
  if (!p) return ''
  if (p === 'Detachment Commander') return 'DC'
  if (p === 'Assistant Detachment Commander') return 'ADC'
  if (p === 'Supervisor') return 'SPV'
  if (p === 'Supervisor Reliever') return 'SIC'
  if (p === 'Safety Marshal') return 'SM'
  if (p === 'CCTV') return 'CCTV'
  if (p === 'Security Assistant') return 'SA'
  return ''
}

function positionFromShort(s: string): Position | null {
  if (s === 'DC') return 'Detachment Commander'
  if (s === 'ADC') return 'Assistant Detachment Commander'
  if (s === 'SPV') return 'Supervisor'
  if (s === 'SIC') return 'Supervisor Reliever'
  if (s === 'SM') return 'Safety Marshal'
  if (s === 'CCTV') return 'CCTV'
  if (s === 'SA') return 'Security Assistant'
  return null
}
