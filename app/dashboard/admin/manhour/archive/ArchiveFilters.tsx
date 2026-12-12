'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { Search, X, Loader2 } from 'lucide-react'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

type Props = {
  source: string
  det: string
  detLabel: string
  type: string
  q: string
}

const DEBOUNCE_MS = 300

export default function ArchiveFilters({ source, det, detLabel, type, q }: Props) {
  const { writeParams } = useUrlParams()
  const [pending, startTransition] = useTransition()

  const [qText, setQText] = useState(q)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const hasFilters = !!(source || det || type || qText.trim())

  // Push a single key change into the URL, always resetting page → 1.
  function pushParam(key: string, value: string) {
    startTransition(() => writeParams((next) => {
      if (value) next.set(key, value)
      else next.delete(key)
      next.delete('page')
    }, { push: true }))
  }

  // Debounced text search (period label).
  function onQChange(value: string) {
    setQText(value)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => pushParam('q', value.trim()), DEBOUNCE_MS)
  }

  // Wholesale clear — every key this page reads, not just the ones with a
  // dedicated control (page.tsx's `searchParams` type is source/det/type/q/page).
  function clearAll() {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    setQText('')
    startTransition(() => writeParams((next) => {
      next.delete('source')
      next.delete('det')
      next.delete('type')
      next.delete('q')
      next.delete('page')
    }, { push: true }))
  }

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [])

  return (
    <div className="flex flex-wrap items-end gap-3 rounded-lg border border-gray-200 bg-white p-3">
      {/* Source segmented control */}
      <div className="flex flex-col gap-1">
        <span className="text-[11px] font-medium uppercase tracking-wider text-gray-500">Source</span>
        <div className="inline-flex overflow-hidden rounded-md border border-gray-300 text-sm">
          {([
            { value: '', label: 'All' },
            { value: 'archived', label: 'Archived' },
            { value: 'live', label: 'Live' },
          ] as const).map((opt) => {
            const active = source === opt.value
            return (
              <button
                key={opt.value || 'all'}
                type="button"
                onClick={() => pushParam('source', opt.value)}
                aria-pressed={active}
                className={cn(`px-3 py-2 transition ${active ? 'bg-indigo-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'} ${opt.value !== 'live' ? 'border-r border-gray-300' : ''}`, TAP_MD)}
              >
                {opt.label}
              </button>
            )
          })}
        </div>
      </div>

      <label className="flex min-w-[260px] flex-1 flex-col gap-1">
        <span className="text-[11px] font-medium uppercase tracking-wider text-gray-500">Detachment</span>
        <DetachmentPicker
          name="archive-det"
          defaultValue={det}
          defaultLabel={detLabel}
          placeholder="Filter by detachment…"
          searchOpts={{ activeOnly: false }}
          onChange={(d) => pushParam('det', d?.id ?? '')}
        />
      </label>

      <label className="flex min-w-[140px] flex-col gap-1">
        <span className="text-[11px] font-medium uppercase tracking-wider text-gray-500">Type</span>
        <select
          value={type}
          onChange={(e) => pushParam('type', e.target.value)}
          className={cn('rounded-md border-gray-300 text-base md:text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400', TAP_SELECT_MD)}
        >
          <option value="">All types</option>
          <option value="dmc">DMC</option>
          <option value="dar">DAR</option>
          <option value="other">Other</option>
        </select>
      </label>

      <label className="flex min-w-[200px] flex-1 flex-col gap-1">
        <span className="text-[11px] font-medium uppercase tracking-wider text-gray-500">Period</span>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" aria-hidden />
          <input
            type="text"
            value={qText}
            onChange={(e) => onQChange(e.target.value)}
            placeholder="e.g. 0326…"
            className={cn('w-full rounded-md border-gray-300 pl-8 text-base md:text-sm focus:border-indigo-400 focus:ring-1 focus:ring-indigo-400', TAP_MD)}
          />
        </div>
      </label>

      <div className="ml-auto flex items-center gap-2 self-end pb-0.5">
        <span className="flex items-center gap-1 text-xs text-gray-400" role="status" aria-live="polite">
          {pending && (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              Updating…
            </>
          )}
        </span>
        {hasFilters && (
          <button
            type="button"
            onClick={clearAll}
            className={cn('inline-flex items-center gap-1 rounded-md border border-gray-300 px-2.5 py-2 text-sm text-gray-600 transition hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500', TAP_MD)}
          >
            <X className="h-4 w-4" aria-hidden />
            Clear
          </button>
        )}
      </div>
    </div>
  )
}
