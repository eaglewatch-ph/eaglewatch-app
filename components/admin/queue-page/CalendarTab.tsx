// components/admin/queue-page/CalendarTab.tsx
//
// Wraps CalendarGrid with:
//   - chip-row filter (used by GM to toggle terminal movement types off)
//   - a legend
// All filtering is performed against `bars` by `kind` — the chip filter
// strips bars whose kind is unchecked, then forwards the filtered list to
// CalendarGrid.
//
// Controlled-or-uncontrolled chip state, matching React form-input idiom:
//   - If `offChipIds` + `onChipToggle` are both provided, the parent owns the
//     state (typically wired to a URL param so refresh preserves the filter,
//     consistent with the FilterBar contract elsewhere in the queue page).
//   - Otherwise, the component manages local state with `defaultOff` chips
//     as the initial off set.

'use client'

import { useMemo, useState } from 'react'
import CalendarGrid from './CalendarGrid'
import type { CalendarTabConfig, CalendarBar } from './types'
import { TAP_MD } from '@/lib/ui/tap-target'

type ChipFilter = { id: string; label: string; toneClass: string; defaultOff?: boolean }

type BarWithKind = CalendarBar & { kind: string }

type CalendarTabConfigWithKind = Omit<CalendarTabConfig, 'bars'> & { bars: BarWithKind[] }

type Props = {
  config: CalendarTabConfigWithKind
  chips?: ChipFilter[]
  legend?: { label: string; toneClass: string }[]
  /** Optional controlled state — when supplied, parent owns the URL-driven set. */
  offChipIds?: Set<string>
  onChipToggle?: (chipId: string, isNowOff: boolean) => void
}

export default function CalendarTab({ config, chips, legend, offChipIds, onChipToggle }: Props) {
  const [internalOff, setInternalOff] = useState<Set<string>>(
    () => new Set((chips ?? []).filter((c) => c.defaultOff).map((c) => c.id)),
  )
  const controlled = offChipIds != null && onChipToggle != null
  const off = controlled ? offChipIds : internalOff

  function toggle(chipId: string) {
    const isCurrentlyOff = off.has(chipId)
    if (controlled) {
      onChipToggle(chipId, !isCurrentlyOff)
      return
    }
    setInternalOff((prev) => {
      const next = new Set(prev)
      if (next.has(chipId)) next.delete(chipId); else next.add(chipId)
      return next
    })
  }

  const visibleBars = useMemo(
    () => (chips ? config.bars.filter((b) => !off.has(b.kind)) : config.bars),
    [chips, off, config.bars],
  )

  return (
    <div className="space-y-3">
      {chips && chips.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {chips.map((c) => {
            const isOff = off.has(c.id)
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => toggle(c.id)}
                className={`text-xs px-2 py-0.5 rounded-full border inline-flex items-center ${TAP_MD} ${isOff ? 'bg-white text-gray-400 border-gray-200 line-through' : 'border-gray-300 text-gray-700'}`}
              >
                <span className={`inline-block w-2 h-2 rounded-full mr-1 align-middle ${c.toneClass}`} />
                {c.label}
              </button>
            )
          })}
        </div>
      )}
      <CalendarGrid {...config} bars={visibleBars} />
      {legend && legend.length > 0 && (
        <div className="flex flex-wrap gap-3 text-xs text-gray-500">
          {legend.map((l) => (
            <span key={l.label} className="inline-flex items-center gap-1">
              <span className={`inline-block w-3 h-3 rounded-sm ${l.toneClass}`} />
              {l.label}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
