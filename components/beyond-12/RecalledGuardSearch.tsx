'use client'

// Picks the recalled (Beyond 12) or covering (Unmanned Post) guard. The guard may be on ANOTHER detachment, so this searches all
// active guards by name or code (the database returns six columns only, this detachment's guards first). Debounced 250 ms, 2+ letters.

import { useEffect, useRef, useState } from 'react'
import { searchBeyond12Guards } from '@/lib/beyond-12/actions'
import type { Beyond12GuardHit } from '@/lib/beyond-12/action-types'

export type PickedGuard = { id: string; label: string }

const inputCls =
  'w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 aria-[invalid=true]:border-red-500'

export default function RecalledGuardSearch({
  label,
  detachmentId,
  value,
  onChange,
  invalid = false,
  note,
}: {
  label: string
  detachmentId: string
  value: PickedGuard | null
  onChange: (guard: PickedGuard | null) => void
  invalid?: boolean
  note?: string
}) {
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<Beyond12GuardHit[]>([])
  const [failed, setFailed] = useState(false)
  const [searched, setSearched] = useState(false)
  const latest = useRef(0)

  useEffect(() => {
    const term = q.trim()
    if (value || term.length < 2) {
      latest.current++ // a search still in flight must not land under the shorter query
      setHits([]); setSearched(false); setFailed(false)
      return
    }
    const ticket = ++latest.current
    const t = setTimeout(async () => {
      try {
        const found = await searchBeyond12Guards(term, detachmentId)
        if (ticket !== latest.current) return
        setHits(found); setFailed(false); setSearched(true)
      } catch {
        if (ticket !== latest.current) return
        setHits([]); setFailed(true); setSearched(true)
      }
    }, 250)
    return () => clearTimeout(t)
  }, [q, value, detachmentId])

  return (
    <div>
      <label id="recalled_guard_label" htmlFor={value ? undefined : 'recalled_guard_search'} className="block text-sm font-medium text-gray-700 mb-1">{label}</label>
      <input type="hidden" name="recalled_guard_id" value={value?.id ?? ''} />
      {value ? (
        <div className="flex items-center justify-between gap-3 rounded-md border border-gray-300 bg-gray-50 px-3 py-2 text-sm">
          <span role="group" aria-labelledby="recalled_guard_label" className="text-gray-900">{value.label}</span>
          <button type="button" onClick={() => { onChange(null); setQ('') }} className="text-blue-600 hover:underline">Change</button>
        </div>
      ) : (
        <>
          <input
            id="recalled_guard_search" type="search" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)}
            placeholder="Type a name or guard code" aria-invalid={invalid || undefined} aria-describedby={invalid ? 'recalled_guard_note' : undefined}
            className={inputCls}
          />
          {failed && <p className="mt-1 text-xs text-red-600">Could not search. Try again.</p>}
          {searched && !failed && hits.length === 0 && <p className="mt-1 text-xs text-gray-500">No guard found. Check the spelling or the code.</p>}
          {hits.length > 0 && (
            <ul className="mt-1 max-h-56 overflow-auto rounded-md border border-gray-200 bg-white text-sm shadow-sm">
              {hits.map((h) => (
                <li key={h.id}>
                  <button
                    type="button"
                    onClick={() => { onChange({ id: h.id, label: h.guard_code ? `${h.full_name} (${h.guard_code})` : h.full_name }); setHits([]); setQ('') }}
                    className="block w-full px-3 py-2 text-left hover:bg-blue-50"
                  >
                    <span className="text-gray-900">{h.full_name}</span>
                    {h.guard_code && <span className="ml-2 text-gray-500">{h.guard_code}</span>}
                    {!h.in_detachment && <span className="block text-xs text-amber-700">Other detachment: {h.detachment_name ?? 'unknown'}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {invalid && <p id="recalled_guard_note" className="mt-1 text-xs text-red-600">{note ?? 'Needed for Final'}</p>}
    </div>
  )
}
