'use client'

import { useState, useTransition } from 'react'
import { useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_ICON_MD, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { actorRoleLabel } from './ActorPill'
import { parseAuditLogHours } from './date-filter'

type Actor = { id: string; email: string | null; role: string | null }

function windowLabel(hours: number): string {
  if (hours % 24 === 0) {
    const days = hours / 24
    return days === 1 ? 'Last 24 hours' : `Last ${days} days`
  }
  return hours === 1 ? 'Last 1 hour' : `Last ${hours} hours`
}

export default function AuditLogFilters({ actors }: { actors: Actor[] }) {
  const { writeParams } = useUrlParams()
  const sp = useSearchParams()
  const [pending, startTransition] = useTransition()

  const [q,      setQ]      = useState(sp.get('q') ?? '')
  const [resource, setResource] = useState(sp.get('resource') ?? '')
  const [actor,  setActor]  = useState(sp.get('actor') ?? '')
  const [from,   setFrom]   = useState(sp.get('from') ?? '')
  const [to,     setTo]     = useState(sp.get('to') ?? '')

  // Rolling window set by a deep link (the Blocked-actions alert). Not an input: it is kept by Apply and removed by its chip.
  const hours = parseAuditLogHours(sp.get('hours'))

  function apply() {
    startTransition(() => writeParams((next) => {
      for (const key of [...next.keys()]) next.delete(key)
      if (q.trim())        next.set('q', q.trim())
      if (resource.trim()) next.set('resource', resource.trim())
      if (actor)           next.set('actor', actor)
      if (from)            next.set('from', from)
      if (to)              next.set('to', to)
      if (hours)           next.set('hours', String(hours))
    }, { push: true }))
  }

  function removeWindow() {
    startTransition(() => writeParams((next) => {
      next.delete('hours')
      next.delete('page')
    }, { push: true }))
  }

  function clearAll() {
    setQ(''); setResource(''); setActor(''); setFrom(''); setTo('')
    startTransition(() => writeParams((next) => {
      for (const key of [...next.keys()]) next.delete(key)
    }, { push: true }))
  }

  return (
    <div className="flex flex-wrap items-end gap-2 bg-white border border-gray-200 rounded-lg p-3">
      <label className="flex flex-col gap-1 flex-1 min-w-[200px]">
        <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider">Action prefix</span>
        <input
          type="text"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="e.g. staff. or guard_movement.review"
          className={cn(TAP_MD, 'text-base md:text-sm rounded-md border-gray-300 focus:border-blue-400 focus:ring-1 focus:ring-blue-400')}
          onKeyDown={(e) => { if (e.key === 'Enter') apply() }}
        />
      </label>

      <label className="flex flex-col gap-1 flex-1 min-w-[200px]">
        <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider">Resource</span>
        <input
          type="text"
          value={resource}
          onChange={(e) => setResource(e.target.value)}
          placeholder="type:id or just an id substring"
          className={cn(TAP_MD, 'text-base md:text-sm rounded-md border-gray-300 focus:border-blue-400 focus:ring-1 focus:ring-blue-400')}
          onKeyDown={(e) => { if (e.key === 'Enter') apply() }}
        />
      </label>

      <label className="flex flex-col gap-1 min-w-[180px]">
        <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider">Actor</span>
        <select
          value={actor}
          onChange={(e) => setActor(e.target.value)}
          className={cn(TAP_SELECT_MD, 'text-base md:text-sm rounded-md border-gray-300 focus:border-blue-400 focus:ring-1 focus:ring-blue-400')}
        >
          <option value="">Any actor</option>
          {actors.map((a) => (
            <option key={a.id} value={a.id}>
              {a.email ?? a.id.slice(0, 8)} {a.role ? `(${actorRoleLabel(a.role)})` : ''}
            </option>
          ))}
        </select>
      </label>

      <label className="flex flex-col gap-1">
        <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider">From</span>
        <input
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          className={cn(TAP_MD, 'text-base md:text-sm rounded-md border-gray-300 focus:border-blue-400 focus:ring-1 focus:ring-blue-400')}
        />
      </label>

      <label className="flex flex-col gap-1">
        <span className="text-[11px] font-medium text-gray-500 uppercase tracking-wider">To</span>
        <input
          type="date"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          className={cn(TAP_MD, 'text-base md:text-sm rounded-md border-gray-300 focus:border-blue-400 focus:ring-1 focus:ring-blue-400')}
        />
      </label>

      {hours && (
        <span className="inline-flex items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 px-3 py-1 text-xs font-medium text-blue-800">
          {windowLabel(hours)}
          <button
            type="button"
            aria-label="Remove time window"
            onClick={removeWindow}
            disabled={pending}
            className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center -mr-1 rounded-full px-1 text-blue-500 hover:bg-blue-100 hover:text-blue-800 disabled:opacity-50')}
          >
            ×
          </button>
        </span>
      )}

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={apply}
          disabled={pending}
          className={cn(TAP_MD, 'px-4 py-1.5 rounded-md text-sm font-medium text-white bg-slate-800 hover:bg-slate-700 disabled:opacity-50')}
        >
          {pending ? 'Filtering…' : 'Filter'}
        </button>
        <button
          type="button"
          onClick={clearAll}
          disabled={pending}
          className={cn(TAP_MD, 'px-3 py-1.5 rounded-md text-sm text-gray-600 hover:bg-gray-100 disabled:opacity-50')}
        >
          Clear
        </button>
      </div>
    </div>
  )
}
