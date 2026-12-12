'use client'
import { useMemo, useState } from 'react'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export function CrosscheckEntityPicker({
  entities, selected, onChange,
}: {
  entities: { key: string; label: string }[]
  selected: string[]
  onChange: (keys: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const filtered = useMemo(
    () => entities.filter((e) => e.label.toLowerCase().includes(q.toLowerCase())),
    [entities, q],
  )
  const toggle = (k: string) =>
    onChange(selected.includes(k) ? selected.filter((x) => x !== k) : [...selected, k])
  return (
    <div className="relative">
      <button type="button" onClick={() => setOpen((o) => !o)}
        className={cn('h-8 rounded-md border border-gray-200 px-3 text-xs text-gray-700 hover:bg-gray-50', TAP_MD)}>
        Sites ({selected.length}/{entities.length}) ▾
      </button>
      {open && (
        <div className="absolute z-30 mt-1 w-64 rounded-md border border-gray-200 bg-white p-2 shadow-lg">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search…"
            className={cn('mb-2 w-full rounded border border-gray-200 px-2 py-1 text-base md:text-xs', TAP_MD)} />
          <div className="mb-2 flex gap-3 text-[11px]">
            <button type="button" onClick={() => onChange(entities.map((e) => e.key))} className={cn('text-indigo-600 hover:underline', TAP_MD)}>Select all</button>
            <button type="button" onClick={() => onChange([])} className={cn('text-gray-500 hover:underline', TAP_MD)}>Clear</button>
          </div>
          <div className="max-h-56 space-y-1 overflow-auto">
            {filtered.map((e) => (
              <label key={e.key} className={cn('flex items-center gap-2 text-xs', TAP_MD)}>
                {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and is the real
                    44px target; a tap anywhere on it is forwarded to this input. A min-height on a
                    replaced element sizes the GLYPH, not the hit area (measured in WebKit: 44x44
                    checkbox). */}
                <input type="checkbox" checked={selected.includes(e.key)} onChange={() => toggle(e.key)} />
                <span className="truncate">{e.label}</span>
              </label>
            ))}
            {filtered.length === 0 && <p className="text-xs text-gray-400">No matches</p>}
          </div>
        </div>
      )}
    </div>
  )
}
