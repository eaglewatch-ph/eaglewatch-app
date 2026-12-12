// lib/sa-inspections/det-actions.ts
// The visit-date rules of the two Detachment Inspection server actions (McDonald's `inspection/det/actions.ts` and Planet Sports
// `planet-sports/inspection/det/actions.ts`), written ONCE so the two cannot drift. Not a server-action file: plain async helpers the
// actions call BEFORE any write or photo upload. Plan docs/superpowers/plans/2026-11-17-det-inspection-payroll-dates.md, Task 5.
//
//  - prepareDetSubmit: versioned payload -> checkNewVisit + (non-admin) the SA's payroll period must be open; legacy queued payload (no
//    visit_fields_v) -> stored UNDATED as posted, never dated from the replay clock, never refused for a locked current period.
//  - prepareDetEdit: EVERY non-admin owner edit is held to the 7-day window and the open-period rule (the DB guard enforces the same);
//    a dated row's date/times are admin-only to change; an undated row can be dated only by an admin.

import {
  MSG_EDIT_PERIOD_LOCKED, MSG_PERIOD_CHECK_FAILED, checkDmcOpenDetailed, checkEditVisit, checkNewVisit, readVisitFields,
} from './visit-fields'
import { detEditAnchor, detEditWindowError, detVisitAsStored, detVisitSpan } from './det-visit'

const NAMES = { start: 'time_in', end: 'time_out' } as const
const cleanText = (fd: FormData, key: string): string | null => {
  const v = (fd.get(key) as string | null)?.trim()
  return v || null
}
const numOrNull = (fd: FormData, key: string): number | null => {
  const v = fd.get(key) as string | null
  return v ? Number(v) : null
}

export type DetRefusal = { error: string; retryAfter?: number }
export const DMC_RETRY_AFTER_SECS = 30

/** Columns the insert gets for the visit: dated (versioned payload, time_spent_mins derived) or undated as posted (legacy payload). */
export async function prepareDetSubmit(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any, saId: string, fd: FormData, opts: { isAdmin: boolean; today: string },
): Promise<DetRefusal | { columns: Record<string, unknown> }> {
  const visit = readVisitFields(fd, NAMES)
  const check = checkNewVisit(visit, opts)
  if ('error' in check) return { error: check.error }
  if (!check.dated) {
    // Legacy payload (an offline item queued before the deploy, or a stale cached page): exactly the old behaviour.
    return { columns: { time_in: cleanText(fd, 'time_in'), time_out: cleanText(fd, 'time_out'), time_spent_mins: numOrNull(fd, 'time_spent_mins') } }
  }
  if (!opts.isAdmin) {
    const lock = await checkDmcOpenDetailed(supabase, saId, visit.visit_date as string)
    if (lock.kind === 'locked') return { error: lock.message }
    if (lock.kind === 'lookup_failed') return { error: MSG_PERIOD_CHECK_FAILED, retryAfter: DMC_RETRY_AFTER_SECS }
  }
  const span = detVisitSpan({ visit_date: visit.visit_date, end_date: visit.end_date, time_in: visit.start_time, time_out: visit.end_time })
  if (!span) return { error: 'The visit dates and times were refused. Check them and try again.' }
  return {
    columns: {
      visit_date: visit.visit_date, end_date: visit.end_date, time_in: visit.start_time, time_out: visit.end_time,
      time_spent_mins: span.mins,
    },
  }
}

export type DetExisting = {
  submitted_by: string; sa_id: string; submitted_at: string
  visit_date: string | null; end_date: string | null; time_in: string | null; time_out: string | null
}

/** The visit part of an update patch. Runs BEFORE any photo upload or write. */
export async function prepareDetEdit(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any, existing: DetExisting, fd: FormData, opts: { isAdmin: boolean; today: string },
): Promise<DetRefusal | { columns: Record<string, unknown> }> {
  if (!opts.isAdmin) {
    const anchor = detEditAnchor(existing)
    const tooOld = detEditWindowError(anchor, opts.today)
    if (tooOld) return { error: tooOld }
    const lock = await checkDmcOpenDetailed(supabase, existing.sa_id, anchor)
    if (lock.kind === 'locked') return { error: MSG_EDIT_PERIOD_LOCKED }
    if (lock.kind === 'lookup_failed') return { error: MSG_PERIOD_CHECK_FAILED, retryAfter: DMC_RETRY_AFTER_SECS }
  }
  const fields = readVisitFields(fd, NAMES)
  const verdict = checkEditVisit(detVisitAsStored(existing), fields, opts)
  if ('error' in verdict) return { error: verdict.error }
  const patch = verdict.patch as { visit_date?: string; end_date?: string }
  if (existing.visit_date) {
    // Stored dated: only an admin writes the span (a non-admin who re-sent it unchanged writes nothing).
    if (!opts.isAdmin) return { columns: {} }
    const span = detVisitSpan({ visit_date: patch.visit_date as string, end_date: patch.end_date as string, time_in: fields.start_time, time_out: fields.end_time })
    if (!span) return { error: 'The visit dates and times were refused. Check them and try again.' }
    return { columns: { ...patch, time_in: fields.start_time, time_out: fields.end_time, time_spent_mins: span.mins } }
  }
  if (patch.visit_date) {
    // Admin adds the visit dates to an undated row.
    const span = detVisitSpan({ visit_date: patch.visit_date, end_date: patch.end_date as string, time_in: fields.start_time, time_out: fields.end_time })
    if (!span) return { error: 'The visit dates and times were refused. Check them and try again.' }
    return { columns: { ...patch, time_in: fields.start_time, time_out: fields.end_time, time_spent_mins: span.mins } }
  }
  // Undated row, no dates posted: the times stay editable as before; time_spent_mins is left untouched.
  return { columns: { time_in: cleanText(fd, 'time_in'), time_out: cleanText(fd, 'time_out') } }
}
