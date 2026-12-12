'use client'

// Visit Date / End Date / Start Time / End Time for the McDo + Planet Sports store inspections (new form and edit form).
// Mirrors OtherActivityForm: End Date is locked to Visit Date until edited, and bumps to +1 day when End Time is before
// Start Time. Payroll credits this typed span, so the live duration line makes an AM/PM slip visible before filing.
// "Today" arrives as a server-provided prop (invariant #5: never read the clock in client render).

import { useState } from 'react'
import { addDaysPHT } from '@/lib/datetime/pht'
import { VISIT_CONFIRM_MINS, VISIT_FIELDS_VERSION, validateVisitSpan, visitSpan, visitTimeSpentMismatch } from '@/lib/sa-inspections/visit-span'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { formatVisitDuration, visitMinDate } from '@/lib/sa-inspections/visit-form'
import { resolveVisitLock, type VisitLockData } from '@/lib/sa-payroll/visit-lock'
import VisitLockBanner from './VisitLockBanner'

export type VisitInitial = {
  visit_date?: string | null
  end_date?: string | null
  start_time?: string | null
  end_time?: string | null
}

type Props = {
  /** 'new' = every field required; 'edit' = the stored row decides (dated vs legacy). */
  mode: 'new' | 'edit'
  /** Server-provided PHT today (YYYY-MM-DD). */
  todayPht: string
  initial?: VisitInitial
  /** The viewer is admin-tier: on edit they may change a dated row's span or add dates to a legacy row; on the new form they may back-date past 7 days. */
  isAdmin?: boolean
  inputCls: string
  labelCls: string
  /** The parent form's separate "Time Spent (mins)" box; a big gap from the typed span shows a non-blocking hint. */
  timeSpentMins?: number | null
  /** New form only: the SA's locked payroll periods (or unknown), so a Visit Date in a submitted/approved period shows a notice. Null/absent = none. */
  visitLock?: VisitLockData | null
  /** Form field names of the two clock times (default start_time / end_time; Detachment inspections post time_in / time_out). */
  startName?: string
  endName?: string
}

const hhmm = (t: string | null | undefined) => (t ?? '').slice(0, 5)

export default function VisitSpanFields({ mode, todayPht, initial, isAdmin = false, inputCls, labelCls, timeSpentMins, visitLock, startName = 'start_time', endName = 'end_time' }: Props) {
  const storedDated = !!initial?.visit_date && !!initial?.end_date
  const dated = mode === 'new' || storedDated
  const legacy = mode === 'edit' && !storedDated
  const readOnly = mode === 'edit' && storedDated && !isAdmin
  const canAddDates = legacy && isAdmin

  const [addOpen, setAddOpen] = useState(false)
  const [visitDate, setVisitDate] = useState(mode === 'new' ? todayPht : (initial?.visit_date ?? ''))
  // The typed End Date, used only once the user edits it (or the stored row already spans two dates).
  const [endDateTyped, setEndDateTyped] = useState<string | null>(
    mode === 'edit' && storedDated && initial?.end_date !== initial?.visit_date ? (initial?.end_date ?? null) : null,
  )
  const [startTime, setStartTime] = useState(hhmm(initial?.start_time))
  const [endTime, setEndTime] = useState(hhmm(initial?.end_time))

  const datesShown = dated || addOpen
  const req = datesShown   // dated row, new form, or legacy row whose dates are being added: all four fields required
  // Locked to Visit Date until edited; +1 day while End Time < Start Time. Derived, so changing the times back resets it.
  const endDate = endDateTyped ?? (visitDate && startTime && endTime && endTime < startTime ? addDaysPHT(visitDate, 1) : visitDate)

  const parts = { visit_date: visitDate, end_date: endDate, start_time: startTime, end_time: endTime }
  const allFilled = datesShown && !!visitDate && !!endDate && !!startTime && !!endTime
  const span = allFilled ? visitSpan(parts) : null
  const spanError = allFilled ? validateVisitSpan(parts) : null
  const mismatch = span && !spanError ? visitTimeSpentMismatch(span.mins, timeSpentMins) : null
  const long = !!span && span.mins > VISIT_CONFIRM_MINS
  // Edit: the confirmation is needed when an admin CHANGES a dated row's span (an unchanged long visit was confirmed when filed) or ADDS
  // dates to a legacy row (checkEditVisit's legacy+admin branch always requires it for a span over 6 h).
  const changed = mode === 'edit' && storedDated && (
    visitDate !== initial?.visit_date || endDate !== initial?.end_date || startTime !== hhmm(initial?.start_time) || endTime !== hhmm(initial?.end_time)
  )
  const addingDates = canAddDates && addOpen
  const needsConfirm = long && !readOnly && (mode === 'new' || changed || addingDates)
  const durationText = span ? `${formatVisitDuration(span.mins)}${span.overnight ? ' (overnight)' : ''}` : null

  const minDate = mode === 'new' && !isAdmin ? visitMinDate(todayPht) : undefined
  const R = <span className="text-red-500 ml-0.5">*</span>
  const lock = readOnly ? 'bg-gray-50 text-gray-600' : ''

  return (
    <div className="sm:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-4">
      <input type="hidden" name="visit_fields_v" value={VISIT_FIELDS_VERSION} />

      {datesShown && (
        <>
          <div>
            <label className={labelCls} htmlFor="visit_date">Visit Date {req && R}</label>
            <input
              id="visit_date" type="date" name="visit_date" required
              min={minDate} max={readOnly ? undefined : todayPht}
              value={visitDate} readOnly={readOnly}
              onChange={(e) => setVisitDate(e.target.value)}
              className={`${inputCls} ${TAP_ALWAYS} ${lock}`}
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="end_date">End Date {req && R}</label>
            <input
              id="end_date" type="date" name="end_date" required
              min={visitDate || undefined} max={readOnly ? undefined : (visitDate ? addDaysPHT(visitDate, 1) : undefined)}
              value={endDate} readOnly={readOnly}
              onChange={(e) => setEndDateTyped(e.target.value)}
              className={`${inputCls} ${TAP_ALWAYS} ${lock}`}
            />
          </div>
          {mode === 'new' && <VisitLockBanner lock={resolveVisitLock(visitLock, visitDate)} />}
        </>
      )}

      <div>
        <label className={labelCls} htmlFor={startName}>Start Time {req && R}</label>
        <input
          id={startName} type="time" name={startName} required={req} autoComplete="off"
          value={startTime} readOnly={readOnly}
          onChange={(e) => setStartTime(e.target.value)}
          className={`${inputCls} ${TAP_ALWAYS} ${lock}`}
        />
      </div>
      <div>
        <label className={labelCls} htmlFor={endName}>End Time {req && R}</label>
        <input
          id={endName} type="time" name={endName} required={req} autoComplete="off"
          value={endTime} readOnly={readOnly}
          onChange={(e) => setEndTime(e.target.value)}
          className={`${inputCls} ${TAP_ALWAYS} ${lock}`}
        />
      </div>

      {durationText && (
        <p className="sm:col-span-2 text-sm text-gray-700" data-testid="visit-duration">
          Duration: <span className="font-medium">{durationText}</span>
        </p>
      )}
      {mismatch && (
        <p
          role="status" data-testid="visit-time-spent-hint"
          className="sm:col-span-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"
        >
          Time Spent says {formatVisitDuration(mismatch.timeSpentMins)}, but the visit times add up to {formatVisitDuration(mismatch.spanMins)}.{' '}
          {readOnly
            ? "Payroll counts the visit times — correct Time Spent if it's wrong, or ask an admin to fix the times."
            : 'Payroll counts the visit times — check AM/PM, or correct Time Spent.'}
        </p>
      )}
      {spanError && !readOnly && (
        <p className="sm:col-span-2 text-sm text-red-700" role="alert">{spanError}</p>
      )}

      {needsConfirm && span && (
        <label key={span.mins} className="sm:col-span-2 flex items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 cursor-pointer">
          {/* sr-only input, the label is the 44px target; validateStep (new) / the server (edit) enforce it */}
          <input type="checkbox" name="visit_long_confirmed" className="peer sr-only" />
          <span className="mt-0.5 w-5 h-5 flex-shrink-0 rounded border-2 border-amber-500 bg-white peer-checked:bg-amber-600 peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500" aria-hidden="true" />
          <span>Yes, this visit really took {formatVisitDuration(span.mins)}</span>
        </label>
      )}

      {readOnly && (
        <p className="sm:col-span-2 text-xs text-gray-500">Only an admin can change the visit date or times.</p>
      )}

      {canAddDates && !addOpen && (
        <div className="sm:col-span-2">
          <button
            type="button" onClick={() => setAddOpen(true)}
            className={`text-sm font-medium text-blue-700 hover:underline ${TAP_ALWAYS}`}
          >
            Add visit dates
          </button>
          <p className="text-xs text-gray-500">This visit has no dates on file. Adding them makes payroll credit the typed times.</p>
        </div>
      )}
      {canAddDates && addOpen && (
        <div className="sm:col-span-2">
          <button
            type="button"
            onClick={() => { setAddOpen(false); setVisitDate(''); setEndDateTyped(null) }}
            className={`text-sm text-gray-600 hover:underline ${TAP_ALWAYS}`}
          >
            Don&apos;t add visit dates
          </button>
        </div>
      )}
    </div>
  )
}
