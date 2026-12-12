'use client'
// "IDOF authorization as of" date for the Dashboard's IDOF tables. ?asof is SERVER-READ (the loader recomputes the
// authorized figures from the dated IDOF ledger), so writes NAVIGATE — never shallow — exactly like DateRangeBar's
// ?from/?to. Everything else in the query (store-list filters, page, from/to, ?as=) is preserved by writeParams.
// `today` / `rangeTo` arrive as props — this file never reads the clock (lint:clock-render).
import { useEffect, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { History } from 'lucide-react'
import { useUrlParams } from '@/lib/use-url-params'
import { AS_OF_PARAM, authDateLabel, formatShortDatePHT, isIsoDate } from '@/lib/store-shifts/date-range'
import { closedStoresNote } from '@/lib/store-shifts/auth-labels'
import { TAP_MD } from '@/lib/ui/tap-target'

/** Re-seed value for the input: keep a half-typed value the user is still editing (focused, not yet a full date). */
function reseedValue(el: HTMLInputElement | null, current: string, next: string): string {
  return el !== null && el === document.activeElement && !isIsoDate(current) ? current : next
}

export function AuthAsOfBar({
  asOf, isToday, today, rangeTo, adjusted, closedSince, undatedClosed, closedPeriod, dataCompletenessHref,
}: {
  /** the normalized date the tables below are computed for */
  asOf: string
  isToday: boolean
  today: string
  /** the trend range's end — offered as a one-click as-of when it is not today */
  rangeTo: string
  /** the requested date was invalid or in the future and the server fell back to today */
  adjusted: boolean
  /** stores in the as-of cohort that have closed since (end_date known) */
  closedSince: number
  /** closed stores with no termination date — left out of the cohort */
  undatedClosed: number
  /** stores left out because the date falls inside a recorded closed period (they reopened later) */
  closedPeriod: number
  /** where to add the missing termination dates; null = the viewer cannot open it, so no link */
  dataCompletenessHref: string | null
}) {
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()
  // Local echo so a half-typed date doesn't fight the URL; re-seeded when the server sends a new (normalised) date.
  const [input, setInput] = useState(asOf)
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    setInput((cur) => reseedValue(inputRef.current, cur, asOf))
  }, [asOf])
  // The server may clamp a request back to the SAME date the user started from (props unchanged, so the effect above
  // never fires) — re-seed when a committed navigation settles too, or the rejected value would stay.
  const wasPending = useRef(false)
  useEffect(() => {
    if (wasPending.current && !isPending) setInput((cur) => reseedValue(inputRef.current, cur, asOf))
    wasPending.current = isPending
  }, [isPending, asOf])

  function commit(date: string | null) {
    startTransition(() => {
      writeParams((sp) => {
        // Today is the default and is never written.
        if (date === null || date === today) sp.delete(AS_OF_PARAM)
        else sp.set(AS_OF_PARAM, date)
      })
    })
  }
  function onDate(value: string) {
    setInput(value)
    if (!isIsoDate(value)) return // empty / half-typed: wait for a full date
    commit(value)
  }

  const showRangeEnd = rangeTo !== today
  const closedNote = closedStoresNote(closedSince, undatedClosed, closedPeriod)
  const inputClass = 'md:h-9 rounded-md border border-input bg-white px-2 text-sm'
  const btnClass = `${TAP_MD} rounded-md border border-gray-200 bg-white px-2.5 text-xs text-gray-600 hover:bg-gray-50 disabled:cursor-default disabled:opacity-50 disabled:hover:bg-white`
  return (
    <div>
      <div className="rounded-xl border border-gray-200 bg-white px-4 py-3 print:hidden" role="group" aria-label="IDOF authorization date">
        <div className="flex flex-wrap items-end gap-3">
          <span className="flex items-center gap-2 text-sm font-semibold text-gray-900">
            <History className="size-4 text-gray-500" aria-hidden="true" /> IDOF authorization as of
          </span>
          <label className="flex flex-col text-xs text-gray-500">
            Date
            <input
              ref={inputRef}
              type="date"
              value={input}
              max={today}
              onChange={(e) => onDate(e.target.value)}
              className={`${TAP_MD} ${inputClass}`}
            />
          </label>
          {/* Enabled while the server is showing today only because it rejected a bad ?asof — Today then clears that param. */}
          <button type="button" className={btnClass} disabled={isToday && !adjusted} onClick={() => commit(null)}>
            Today
          </button>
          {showRangeEnd && (
            <button type="button" className={btnClass} disabled={asOf === rangeTo} onClick={() => commit(rangeTo)}>
              Use range end ({formatShortDatePHT(rangeTo)})
            </button>
          )}
          <span className="ml-auto text-xs text-gray-500" aria-live="polite">
            {isPending ? 'Updating…' : isToday ? `Today (${authDateLabel(asOf)})` : authDateLabel(asOf)}
          </span>
        </div>
        {adjusted && <p className="mt-2 text-xs text-amber-700">That date isn&apos;t available (invalid or in the future) — showing today.</p>}
      </div>
      {!isToday && (
        <div className="mt-1.5 space-y-0.5 text-xs text-gray-500">
          <p>
            Authorized figures are the IDOF ledger on {authDateLabel(asOf)}; scheduled figures are today&apos;s duty windows.
            Covers stores active on {authDateLabel(asOf)}.
          </p>
          {closedNote && (
            <p>
              {closedNote}
              {undatedClosed > 0 && dataCompletenessHref && (
                <> <Link href={dataCompletenessHref} className="text-blue-600 underline">Add termination dates</Link></>
              )}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
