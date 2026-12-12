// lib/doc201/clinic-ics.ts
//
// "Add to calendar" download for the medical officer: one all-day event on the
// 1st of every month in the horizon that has APE/Chest PA renewals due, so the
// clinic months show up in their own calendar app.
//
// DECISION (plan R7-3, T11): the calendar SWITCHES to the planner's unit. The event's headline is the number of GUARDS
// whose first APE / Chest PA falls due that month (distinct guards, one visit renews both), the same figure the capacity
// planner's cohort shows — it used to print a per-DOCUMENT count under the words "guards due", so the calendar and the
// planner disagreed about the same month. The per-document split (APE a, Chest PA b) stays in the DESCRIPTION, labelled
// as documents, because the clinic still prepares per-document paperwork. A month in which documents fall due but every
// such guard is already counted earlier (overdue, or an earlier month) gets NO event: nobody new arrives that month.
//
// This is a DOWNLOAD, not a subscribed feed — a tokenized no-cookie feed URL
// is deliberately out of scope.
//
// No Supabase, no React — vitest-covered.

import { foldLine, icsEscape, ymdToIcsDate, nextDayIcsDate, icsStamp } from '@/lib/ics/rfc5545'
import { DOC201_MEDICAL_KEYS, DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from './expiry'

const CALENDAR_LINK = '/dashboard/admin/deployment/expiring-files?tab=overview#due-by-month'

export interface ClinicMonthCohort {
  /** 'YYYY-MM' */
  month: string
  /** Distinct guards whose EARLIEST APE / Chest PA due date is in this month (doc201_clinic_episodes) — the headline. */
  guards: number
  /** Documents (APE + Chest PA) falling due in this month, per-type below — the split in the description. */
  count: number
  perType: Partial<Record<Doc201GridKey, number>>
}

/** Joins the per-document month cohorts (medical-reader) with the guard cohorts (doc201_clinic_episodes) by month. A month the
 *  guard series does not carry has no new guards. */
export function withGuardCohorts(
  docCohorts: ReadonlyArray<Omit<ClinicMonthCohort, 'guards'>>,
  guardCohorts: ReadonlyArray<{ month: string; count: number }>,
): ClinicMonthCohort[] {
  const guards = new Map(guardCohorts.map((g) => [g.month, g.count]))
  return docCohorts.map((c) => ({ ...c, guards: guards.get(c.month) ?? 0 }))
}

/** @param dtstamp ISO timestamp — passed explicitly so output is deterministic.
 *  @param basis  Per-type import freshness for APE / Chest PA
 *    (footerBasisLine in ./freshness-labels). Appended to every event's
 *    DESCRIPTION: the medical officer schedules a clinic month off these
 *    counts, and a downloaded event outlives the screen it came from — if the
 *    APE column was missing from the newest export, the count is as of an
 *    older file and the calendar entry has to say so. Optional so the pure
 *    tests can call the builder without a freshness fixture. */
export function buildClinicIcs(
  cohorts: ClinicMonthCohort[],
  dtstamp: string,
  basis?: string | null,
): string {
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Eaglewatch//201 Clinic Months//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ]

  for (const c of cohorts) {
    if (c.guards <= 0) continue
    const first = `${c.month}-01`
    const split = DOC201_MEDICAL_KEYS
      .map((k) => ({ k, v: c.perType[k] ?? 0 }))
      .filter((e) => e.v > 0)
      .map((e) => `${DOC201_GRID_SHORT_LABELS[e.k]} ${e.v}`)
      .join(', ')
    const docs = split ? `Documents due: ${split}. ` : ''

    lines.push(
      'BEGIN:VEVENT',
      `UID:clinic-month-${c.month}@eaglewatch`,
      `DTSTAMP:${icsStamp(dtstamp)}`,
      `DTSTART;VALUE=DATE:${ymdToIcsDate(first)}`,
      `DTEND;VALUE=DATE:${nextDayIcsDate(first)}`,
      `SUMMARY:${icsEscape(`APE/Chest PA clinic month — ${c.guards} guards due`)}`,
      `DESCRIPTION:${icsEscape(
        `${docs}One visit per guard: a guard is counted in the month their first document falls due. Plan the batch: ${CALENDAR_LINK}${basis ? `\n\n${basis}` : ''}`,
      )}`,
      'END:VEVENT',
    )
  }

  lines.push('END:VCALENDAR')
  return lines.map(foldLine).join('\r\n') + '\r\n'
}
