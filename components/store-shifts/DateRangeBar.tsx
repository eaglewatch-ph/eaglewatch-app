'use client'
// Start/End range for the Dashboard (spec §6). ?from/?to are SERVER-READ (the
// trend loader), so writes NAVIGATE. `today`/`earliest` arrive as props — this
// file never reads the clock (lint:clock-render).
import { useEffect, useRef, useState, useTransition } from 'react'
import { CalendarRange } from 'lucide-react'
import { useUrlParams } from '@/lib/use-url-params'
import {
  RANGE_PRESETS, applyRangeParams, formatRangeLabel, formatShortDatePHT, isIsoDate,
  matchingPreset, presetRange, type RangePreset,
} from '@/lib/store-shifts/date-range'
import { TAP_MD } from '@/lib/ui/tap-target'

/** Re-seed value for one input: keep a half-typed value the user is still editing (focused, not yet a full date). */
function reseedValue(el: HTMLInputElement | null, current: string, next: string): string {
  return el !== null && el === document.activeElement && !isIsoDate(current) ? current : next
}

export function DateRangeBar({
  from, to, today, earliest, adjusted, clampedToEarliest,
}: {
  from: string; to: string; today: string; earliest: string | null; adjusted: boolean; clampedToEarliest: boolean
}) {
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()
  // Local echo so a half-typed date doesn't fight the URL; re-seeded when the
  // server sends a new (normalised) range.
  const [fromInput, setFromInput] = useState(from)
  const [toInput, setToInput] = useState(to)
  const fromRef = useRef<HTMLInputElement>(null)
  const toRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    setFromInput((cur) => reseedValue(fromRef.current, cur, from))
    setToInput((cur) => reseedValue(toRef.current, cur, to))
  }, [from, to])
  // The server may clamp/normalise a request back to the SAME range the user
  // started from (props unchanged, so the effect above never fires) — re-seed
  // when a committed navigation settles too, or the rejected value would stay.
  const wasPending = useRef(false)
  useEffect(() => {
    if (wasPending.current && !isPending) {
      setFromInput((cur) => reseedValue(fromRef.current, cur, from))
      setToInput((cur) => reseedValue(toRef.current, cur, to))
    }
    wasPending.current = isPending
  }, [isPending, from, to])

  const bounds = { earliest, today }
  const active = matchingPreset({ from, to }, bounds)
  const min = earliest ?? today

  function commit(next: { from: string; to: string }) {
    startTransition(() => {
      writeParams((sp) => applyRangeParams(sp, next, bounds))
    })
  }
  function onDate(which: 'from' | 'to', value: string) {
    if (which === 'from') setFromInput(value); else setToInput(value)
    if (!isIsoDate(value)) return
    // Never commit an empty/half-typed counterpart — fall back to the server range.
    const otherFrom = isIsoDate(fromInput) ? fromInput : from
    const otherTo = isIsoDate(toInput) ? toInput : to
    commit(which === 'from' ? { from: value, to: otherTo } : { from: otherFrom, to: value })
  }
  function onPreset(p: RangePreset) { commit(presetRange(p, bounds)) }

  const note = earliest === null
    ? 'History starts accruing tonight — showing today only.'
    : adjusted || clampedToEarliest
      ? `Showing ${formatRangeLabel(from, to)}; history starts ${formatShortDatePHT(earliest)}.`
      : null

  // TAP_MD: min-height works on an <input> (TAP_SELECT_* is for native <select>); md:h-9 keeps the old desktop height.
  const inputClass = 'md:h-9 rounded-md border border-input bg-white px-2 text-sm'
  return (
    <div className="rounded-xl border border-gray-200 bg-white px-4 py-3 print:hidden" role="group" aria-label="Trend date range">
      <div className="flex flex-wrap items-end gap-3">
        <span className="flex items-center gap-2 text-sm font-semibold text-gray-900">
          <CalendarRange className="size-4 text-gray-500" aria-hidden="true" /> Trend range
        </span>
        <label className="flex flex-col text-xs text-gray-500">
          Start
          <input ref={fromRef} type="date" value={fromInput} min={min} max={toInput || today} onChange={(e) => onDate('from', e.target.value)} className={`${TAP_MD} ${inputClass}`} />
        </label>
        <label className="flex flex-col text-xs text-gray-500">
          End
          <input ref={toRef} type="date" value={toInput} min={fromInput || min} max={today} onChange={(e) => onDate('to', e.target.value)} className={`${TAP_MD} ${inputClass}`} />
        </label>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Range presets">
          {RANGE_PRESETS.map((p) => (
            <button
              key={p.key}
              type="button"
              aria-pressed={active === p.key}
              onClick={() => onPreset(p.key)}
              className={`${TAP_MD} rounded-md border px-2.5 text-xs ${active === p.key ? 'border-gray-900 bg-gray-900 text-white' : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'}`}
            >
              {p.label}
            </button>
          ))}
        </div>
        <span className="ml-auto text-xs text-gray-500" aria-live="polite">
          {isPending ? 'Updating…' : formatRangeLabel(from, to)}
        </span>
      </div>
      {note && <p className="mt-2 text-xs text-amber-700">{note}</p>}
    </div>
  )
}
