'use client'
// components/dashboard/ExpiryCalendarStrip.tsx
// Interactive half of the Tier-5 expiry calendar: 7 day-cells with count-only
// chips (so the grid survives 390px), chip click toggles a detail list whose
// items deep-link to the existing surfaces (document register / detachment
// panel). Receives plain serializable props only — RSC boundary.

import { useState } from 'react'
import Link from 'next/link'
import type { ExpiryDay, ExpiryItem, ExpirySource } from '@/lib/dashboard/health/expiry-calendar-pure'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type Sel = { date: string; source: ExpirySource } | null

// `TAP_MD` and NOT `TAP_ICON_MD`, deliberately. Measured in WebKit at 390 on
// these exact class strings (e2e/tap-targets/dashboard-slice-probe.mjs):
//
//   - the chip goes 20.5px -> 44px TALL and the strip 92.5px -> 139.5px, with
//     no horizontal change anywhere: min-height costs no width, and height is
//     the axis a thumb misses on, since the two chips in a day cell are
//     stacked 2px apart;
//   - `TAP_ICON_MD` would put a 44px chip in a cell with **40.28px** of content
//     box, so the chip spills out of its own cell. 🚨 It does NOT show up as a
//     page scrollbar and a scrollWidth assertion will not catch it: Tailwind's
//     `grid-cols-7` is `repeat(7, minmax(0, 1fr))`, so the tracks cannot be
//     pushed wider by their content — the grid keeps fitting and the damage
//     stays inside the cell;
//   - and `TAP_ICON_MD`'s `md:min-w-0` would clobber this chip's own
//     `min-w-[1.5rem]`, shrinking it 24px -> 19.31px on DESKTOP. `TAP_MD`
//     touches neither width.
//
// A hit slop is wrong here for the CalendarGrid reason (#1004): the
// neighbouring day cells are themselves targets ~48px away, so a 44px square
// centred on a chip would reach into them and cause mis-taps, not prevent them.
const CHIP_BASE =
  `min-w-[1.5rem] rounded-full px-1.5 py-0.5 text-[11px] font-semibold tabular-nums ring-1 transition-colors ${TAP_MD}`
const CHIP_DOC = 'bg-blue-50 text-blue-700 ring-blue-200 hover:bg-blue-100'
const CHIP_DOC_ON = 'bg-blue-600 text-white ring-blue-600'
const CHIP_IDOF = 'bg-amber-50 text-amber-700 ring-amber-200 hover:bg-amber-100'
const CHIP_IDOF_ON = 'bg-amber-500 text-white ring-amber-500'

export function ExpiryCalendarStrip({ days, items }: { days: ExpiryDay[]; items: ExpiryItem[] }) {
  const [sel, setSel] = useState<Sel>(null)

  const toggle = (date: string, source: ExpirySource) =>
    setSel(s => (s && s.date === date && s.source === source ? null : { date, source }))

  const selected = sel ? items.filter(i => i.date === sel.date && i.source === sel.source) : []

  return (
    <div className="mt-2">
      <div className="grid grid-cols-7 gap-1">
        {days.map(d => (
          <div
            key={d.date}
            className={`rounded-md border p-1.5 text-center ${
              d.isToday ? 'border-blue-200 bg-blue-50/50' : 'border-gray-100 bg-gray-50/50'
            }`}
          >
            <div className="text-[10px] text-gray-400">{d.dowLabel}</div>
            <div className="text-[11px] font-medium text-gray-700 mb-1 whitespace-nowrap">{d.dayLabel}</div>
            <div className="flex flex-col items-center gap-0.5">
              {d.docCount > 0 && (
                <button
                  type="button"
                  onClick={() => toggle(d.date, 'document')}
                  aria-pressed={sel?.date === d.date && sel?.source === 'document'}
                  aria-expanded={sel?.date === d.date && sel?.source === 'document'}
                  aria-controls="expiry-calendar-detail"
                  aria-label={`${d.docCount} document${d.docCount === 1 ? '' : 's'} expiring ${d.dayLabel}`}
                  className={`${CHIP_BASE} ${
                    sel?.date === d.date && sel?.source === 'document' ? CHIP_DOC_ON : CHIP_DOC
                  }`}
                >
                  {d.docCount}
                </button>
              )}
              {d.idofCount > 0 && (
                <button
                  type="button"
                  onClick={() => toggle(d.date, 'idof')}
                  aria-pressed={sel?.date === d.date && sel?.source === 'idof'}
                  aria-expanded={sel?.date === d.date && sel?.source === 'idof'}
                  aria-controls="expiry-calendar-detail"
                  aria-label={`${d.idofCount} temporary IDOF augmentation${d.idofCount === 1 ? '' : 's'} expiring ${d.dayLabel}`}
                  className={`${CHIP_BASE} ${
                    sel?.date === d.date && sel?.source === 'idof' ? CHIP_IDOF_ON : CHIP_IDOF
                  }`}
                >
                  {d.idofCount}
                </button>
              )}
              {d.docCount === 0 && d.idofCount === 0 && (
                <span className="text-[10px] text-gray-300" aria-hidden="true">—</span>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="mt-1.5 flex items-center gap-3 text-[10px] text-gray-400">
        <span className="flex items-center gap-1">
          <span className="h-2 w-2 rounded-full bg-blue-400" aria-hidden="true" /> employee documents
        </span>
        <span className="flex items-center gap-1">
          <span className="h-2 w-2 rounded-full bg-amber-400" aria-hidden="true" /> temp IDOF augmentations
        </span>
      </div>

      {sel && selected.length > 0 && (
        <ul id="expiry-calendar-detail" className="mt-2 divide-y divide-gray-100 border-t border-gray-100">
          {selected.map(i => (
            <li key={i.id}>
              <Link
                href={i.href}
                className={cn('flex items-center justify-between gap-2 rounded px-1 py-1.5 hover:bg-gray-50', TAP_MD)}
              >
                <span className="min-w-0">
                  <span className="block truncate text-sm text-gray-800">{i.label}</span>
                  <span className="block truncate text-[11px] text-gray-400">{i.subject}</span>
                </span>
                <span className="shrink-0 text-[11px] text-gray-400 tabular-nums">{i.date}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
