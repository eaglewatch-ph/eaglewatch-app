// lib/sa-inspections/visit-form.ts
// Client-side helpers shared by both SP inspection forms (new + edit): the duration text and the step-0 check for the
// visit dates. Pure; "today" is passed in (invariant #5: no clock reads in client code).

import { addDaysPHT } from '@/lib/datetime/pht'
import {
  VISIT_BACKDATE_DAYS,
  VISIT_CONFIRM_MINS,
  validateVisitDateWindow,
  validateVisitSpan,
  visitSpan,
} from '@/lib/sa-inspections/visit-span'

/** "1 h 0 min" — the same shape the live duration line and the detail view print. */
export function formatVisitDuration(mins: number): string {
  return `${Math.floor(mins / 60)} h ${mins % 60} min`
}

export type VisitFormValues = {
  visit_date: string
  end_date: string
  start_time: string
  end_time: string
  confirmed: boolean
}

export type VisitFormRules = {
  todayPht: string
  /** New forms and non-admin edits: the visit date must be within the last 7 days. Admins are only held to "not future". */
  enforceWindow: boolean
}

const MSG_REQUIRED = 'Please fill in all required fields in this step.'

/** Step-0 check of the four visit fields (all required). Null when fine. */
export function validateVisitFormValues(v: VisitFormValues, rules: VisitFormRules): string | null {
  if (!v.visit_date || !v.end_date || !v.start_time || !v.end_time) return MSG_REQUIRED
  const spanErr = validateVisitSpan(v)
  if (spanErr) return spanErr
  if (rules.enforceWindow) {
    const winErr = validateVisitDateWindow(v.visit_date, rules.todayPht)
    if (winErr) return winErr
  } else if (v.visit_date > rules.todayPht) {
    return "A visit date can't be in the future."
  }
  const span = visitSpan(v)
  if (span && span.mins > VISIT_CONFIRM_MINS && !v.confirmed) {
    return `Please tick the box to confirm this visit really took ${formatVisitDuration(span.mins)}.`
  }
  return null
}

/** Earliest date a non-admin may pick (inclusive). */
export const visitMinDate = (todayPht: string): string => addDaysPHT(todayPht, -VISIT_BACKDATE_DAYS)

/** Reads the four fields + confirmation out of a <form>'s elements (the wizard keeps its step inputs in the DOM). */
export function readVisitFormValues(
  els: HTMLFormControlsCollection,
  names: { start: string; end: string } = { start: 'start_time', end: 'end_time' },
): VisitFormValues {
  const val = (n: string) => ((els.namedItem(n) as HTMLInputElement | null)?.value ?? '')
  const conf = els.namedItem('visit_long_confirmed') as HTMLInputElement | null
  return {
    visit_date: val('visit_date'),
    end_date: val('end_date'),
    start_time: val(names.start),
    end_time: val(names.end),
    confirmed: conf?.checked === true,
  }
}
