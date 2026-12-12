'use client'

import { useEffect, useMemo, useState } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addDaysPHT, diffDaysPHT } from '@/lib/datetime/pht'

interface Props {
  /** YYYY-MM-DD inclusive */
  periodStart: string
  /** YYYY-MM-DD inclusive */
  periodEnd: string
  onChange: (start: string, end: string) => void
  /** Pass true to dim controls + show spinner on the active chip while
   *  the parent is committing a server-side navigation. */
  isPending?: boolean
  className?: string
  /** Show an "All" chip that clears the window (calls onChange('', '')). */
  showAll?: boolean
  /** Let a cleared date box apply as an open bound (onChange('', end) / onChange(start, '')). Default off: a cleared box is ignored,
   *  as it always was, so every other user of the chips is unchanged. 'end': only a cleared END box applies (the start stays required). */
  allowOpenBounds?: boolean | 'end'
  /** The text of the "All" chip (default 'All'). A page whose chip is a bounded window names it honestly, e.g. 'Last 12 months'. */
  allLabel?: string
  /** PHT date of the earliest record. When set, shows an "All" chip that applies the concrete
   *  pair (allStart, today) instead of clearing the window, for pages whose URL, export and
   *  grouping need real dates. Unset or empty: no chip, so every other user is unchanged. */
  allStart?: string | null
  // Server-computed (todayPHT()) — never derive it from the device clock
  // here, or the server HTML and the device clock can disagree and fail
  // hydration.
  today: string
}

/**
 * Shared period filter: 1d / 7d / 30d / All preset chips + custom start–end
 * date inputs. Used on the non-compliance dashboards, UIR Approval Queue,
 * and per-employee deviation/duty-pattern pages.
 *
 * Visual loading feedback when isPending=true:
 *  - dims to 60% opacity
 *  - disables chips
 *  - shows a small spinner on the currently-active chip
 *
 * The custom date inputs commit on blur or Enter so each keystroke doesn't
 * fire a separate navigation.
 */
export default function PeriodFilterChips({
  periodStart, periodEnd, onChange, isPending = false, className, showAll = false, allowOpenBounds = false, allLabel = 'All', allStart, today,
}: Props) {
  const [draftStart, setDraftStart] = useState(periodStart)
  const [draftEnd, setDraftEnd] = useState(periodEnd)
  useEffect(() => { setDraftStart(periodStart) }, [periodStart])
  useEffect(() => { setDraftEnd(periodEnd) }, [periodEnd])

  const canCommit = (draft: string, current: string, isEnd = false) => (draft !== '' || allowOpenBounds === true || (isEnd && allowOpenBounds === 'end')) && draft !== current

  function setPreset(days: number) {
    // PHT calendar dates — `new Date().toISOString()` is the UTC date, one day
    // early between 00:00 and 08:00 PHT (CLAUDE.md invariant #5). Anchor on the
    // server-computed `today` prop (not the device clock) so a preset ends on the
    // same day the active-chip detection and the All chip compare against.
    onChange(addDaysPHT(today, -days), today)
  }

  // `today` is server-computed (todayPHT()) — never derive it from the device
  // clock here, or the server HTML and the device clock can disagree and
  // fail hydration.
  const activePreset = useMemo(() => {
    if (allStart && periodStart === allStart && periodEnd === today) return 'all'
    if (showAll && !periodStart && !periodEnd) return 'all'
    if (periodEnd !== today) return null
    const days = diffDaysPHT(periodStart, today)
    if (days === 1)  return '1d'
    if (days === 7)  return '7d'
    if (days === 14) return '14d'
    if (days === 30) return '30d'
    return null
  }, [periodStart, periodEnd, showAll, allStart, today])

  return (
    <div className={`flex flex-wrap items-center gap-2 transition-opacity ${isPending ? 'opacity-60' : ''} ${className ?? ''}`}>
      <span className="text-sm font-medium text-gray-700 mr-1 w-full sm:w-auto">Period:</span>
      {[
        { id: '1d',  label: '1d',  days: 1 },
        { id: '7d',  label: '7d',  days: 7 },
        { id: '14d', label: '14d', days: 14 },
        { id: '30d', label: '30d', days: 30 },
      ].map((p) => (
        <button
          key={p.id}
          onClick={() => setPreset(p.days)}
          disabled={isPending}
          className={`inline-flex items-center justify-center px-3 py-1.5 rounded-lg text-sm font-medium border transition-colors disabled:cursor-not-allowed ${TAP_MD} ${
            activePreset === p.id
              ? 'bg-blue-600 text-white border-blue-600'
              : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
          }`}
        >
          {activePreset === p.id && isPending ? (
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block h-3 w-3 rounded-full border-2 border-white border-t-transparent animate-spin" />
              {p.label}
            </span>
          ) : p.label}
        </button>
      ))}
      {(showAll || !!allStart) && (
        <button
          onClick={() => (allStart ? onChange(allStart, today) : onChange('', ''))}
          disabled={isPending}
          className={`inline-flex items-center justify-center px-3 py-1.5 rounded-lg text-sm font-medium border transition-colors disabled:cursor-not-allowed ${TAP_MD} ${
            activePreset === 'all'
              ? 'bg-blue-600 text-white border-blue-600'
              : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
          }`}
        >
          {allLabel}
        </button>
      )}
      <div className="flex items-center gap-2 w-full sm:w-auto sm:ml-2 mt-1 sm:mt-0">
        <input
          type="date"
          value={draftStart}
          onChange={(e) => setDraftStart(e.target.value)}
          onBlur={() => { if (canCommit(draftStart, periodStart)) onChange(draftStart, periodEnd); else if (draftStart === '') setDraftStart(periodStart) }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && canCommit(draftStart, periodStart)) {
              onChange(draftStart, periodEnd)
            }
          }}
          disabled={isPending}
          className={`px-2 py-1.5 rounded-lg border border-gray-300 text-base md:text-sm disabled:opacity-60 ${TAP_MD}`}
        />
        <span className="text-gray-400">–</span>
        <input
          type="date"
          value={draftEnd}
          onChange={(e) => setDraftEnd(e.target.value)}
          onBlur={() => { if (canCommit(draftEnd, periodEnd, true)) onChange(periodStart, draftEnd) }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && canCommit(draftEnd, periodEnd, true)) {
              onChange(periodStart, draftEnd)
            }
          }}
          disabled={isPending}
          className={`px-2 py-1.5 rounded-lg border border-gray-300 text-base md:text-sm disabled:opacity-60 ${TAP_MD}`}
        />
      </div>
    </div>
  )
}
