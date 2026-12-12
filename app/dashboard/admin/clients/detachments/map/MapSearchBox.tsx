'use client'
import { useId, useMemo, useState } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { LensPin } from '@/lib/map-lenses/types'

// Pure client-side site search over the loaded pins (Map PR8 §4.6). No fetch —
// matches name/client/city substrings; selecting flies the map + opens the pin.
export function MapSearchBox({
  pins, onPick, inputRef,
}: {
  pins: LensPin[]
  onPick: (pin: LensPin) => void
  inputRef?: React.RefObject<HTMLInputElement | null>
}) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const listId = useId()
  const results = useMemo(() => {
    const term = q.trim().toLowerCase()
    if (term.length < 2) return []
    return pins
      .filter((p) => `${p.name} ${p.popup.subtitle}`.toLowerCase().includes(term))
      .slice(0, 8)
  }, [q, pins])

  return (
    <div className="w-56">
      <input
        ref={inputRef}
        type="search"
        value={q}
        placeholder="Search sites…"
        aria-label="Search sites" aria-expanded={open} aria-controls={listId}
        onChange={(e) => { setQ(e.target.value); setOpen(true) }}
        onFocus={() => setOpen(true)}
        className={cn(TAP_MD, 'w-full rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-base md:text-sm shadow-sm')}
      />
      {open && results.length > 0 && (
        <ul id={listId} className="mt-1 max-h-56 overflow-auto rounded-lg border border-gray-200 bg-white shadow-lg text-sm">
          {results.map((p) => (
            <li key={p.id}>
              <button type="button"
                onClick={() => { onPick(p); setOpen(false); setQ(p.name) }}
                className={cn(TAP_MD, 'block w-full px-3 py-1.5 text-left hover:bg-gray-50')}>
                <span className="font-medium text-gray-800">{p.name}</span>
                {p.popup.subtitle && <span className="block text-xs text-gray-400 truncate">{p.popup.subtitle}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
