// lib/sa-inspections/visit-fields.ts
// Server-side rules for the typed visit span on SP inspections, shared by both store actions (McDonald's + Planet
// Sports) so the two cannot drift. Pure except `checkDmcOpenDetailed`, which reads through the caller's client.
// The DB guard trigger (20261104120000) enforces the same rules for direct writes; this layer gives the friendly copy.

import { isDmcLocked } from '@/lib/sa-payroll/dmc-lock'
import {
  VISIT_CONFIRM_MINS, VISIT_FIELDS_VERSION, validateVisitSpan, validateVisitDateWindow, visitSpan,
} from './visit-span'

// Two causes, two messages: telling an SA to withdraw a submission for a visit that is simply too old sends them round in a circle.
export const MSG_VISIT_TOO_OLD = 'This visit date is more than 7 days ago. Ask an admin to record it.'
export const MSG_VISIT_PERIOD_LOCKED =
  "This visit date is in a payroll period that's already submitted or approved. If your submission is still waiting for review, open SA Payroll and tap Withdraw submission, then try again. Otherwise ask an admin to record it."
// The det visit index (#2327): a second live copy of one SA's visit to one site at the same date and times.
export const MSG_VISIT_ALREADY_FILED = 'You already filed an inspection for this site at these times. Check your list before submitting again.'
export const MSG_VISIT_EDIT_COLLIDES = 'Another inspection of this site at these times already exists for the same SA. Change the site or the times, or open the existing one.'
export const MSG_FILING_CHECK_FAILED = 'Could not confirm whether this inspection was already saved. Please try again.'
// Not retryable: the form ID (client_submission_id) of this filing is already used by a row this account did not file, so nothing of this filing saved.
export const MSG_CLIENT_ID_USED = 'This report could not be saved because its form ID is already used by another filing. Open a new inspection form and file it again.'
// Not retryable: the client row an SP inspection form files under is missing or renamed, which only an admin can fix.
export const MSG_CLIENT_NOT_SET_UP = 'This inspection form is not set up for its client yet. Please contact an admin.'
// The store posted does not belong to this form's client (or is not a single_post store). Fixed copy for the action check AND the store trigger's 23514.
export const MSG_STORE_NOT_OURS_MCDO = "That store doesn't belong to McDonald's. Pick a store from the list."
export const MSG_STORE_NOT_OURS_PS = "That store doesn't belong to Planet Sports. Pick a store from the list."
export const MSG_ADMIN_ONLY_CHANGE = 'Only an admin can change the visit date or times.'
export const MSG_ADMIN_ONLY_ADD = 'Only an admin can add visit dates to an existing inspection.'
export const MSG_DATES_REQUIRED = 'Visit Date, End Date, Start Time and End Time are required.'
export const MSG_CONFIRM_LONG = 'Please confirm that this visit really took more than 6 hours.'
export const MSG_PERIOD_CHECK_FAILED = 'Could not check the payroll period right now. Please try again.'
// Owner edits of a Detachment Inspection (20261218100000): the SP rules applied to EVERY edit, not only date/time changes.
export const MSG_EDIT_TOO_OLD = 'This inspection is more than 7 days old. Ask an admin to change it.'
export const MSG_EDIT_PERIOD_LOCKED =
  "This inspection is in a payroll period that's already submitted or approved. Ask an admin to change it."
const MSG_SPAN_REFUSED = 'The visit dates and times were refused. Check them and try again.'

export type VisitFields = {
  /** The payload carries the hidden `visit_fields_v` marker (new forms). Absent = legacy format. */
  versioned: boolean
  visit_date: string | null
  end_date: string | null
  start_time: string | null
  end_time: string | null
  longConfirmed: boolean
}

function clean(fd: FormData, key: string): string | null {
  const v = fd.get(key)
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/** `names` = the form field names of the two clock times (SP: start_time/end_time, the default; Detachment: time_in/time_out).
 *  The returned keys never change. */
export function readVisitFields(fd: FormData, names: { start: string; end: string } = { start: 'start_time', end: 'end_time' }): VisitFields {
  return {
    versioned: fd.get('visit_fields_v') === VISIT_FIELDS_VERSION,
    visit_date: clean(fd, 'visit_date'),
    end_date: clean(fd, 'end_date'),
    start_time: clean(fd, names.start),
    end_time: clean(fd, names.end),
    longConfirmed: fd.get('visit_long_confirmed') === 'on',
  }
}

/** Span rules every dated write shares: valid span, not in the future, and > 6 h needs the confirmation. */
function checkSpan(f: VisitFields, today: string, requireConfirm: boolean): string | null {
  if (!f.visit_date || !f.end_date || !f.start_time || !f.end_time) return MSG_DATES_REQUIRED
  const spanError = validateVisitSpan(f)
  if (spanError) return spanError
  if (f.visit_date > today) return "A visit date can't be in the future."
  const span = visitSpan(f)
  if (!span) return MSG_DATES_REQUIRED
  if (requireConfirm && span.mins > VISIT_CONFIRM_MINS && !f.longConfirmed) return MSG_CONFIRM_LONG
  return null
}

/**
 * Insert. Returns:
 *  - `{ dated: false }` for a legacy payload (no `visit_fields_v`): the row is stored without dates, as before;
 *  - `{ dated: true, fields }` when the dates are valid;
 *  - `{ error }` otherwise.
 * Admin tier skips the 7-day window (and the period-lock check, see checkDmcOpenDetailed); span validation always applies.
 */
export function checkNewVisit(
  f: VisitFields, opts: { isAdmin: boolean; today: string },
): { dated: false } | { dated: true } | { error: string } {
  if (!f.versioned) return { dated: false }
  const err = checkSpan(f, opts.today, true)
  if (err) return { error: err }
  if (!opts.isAdmin) {
    const w = validateVisitDateWindow(f.visit_date as string, opts.today)
    if (w) return { error: MSG_VISIT_TOO_OLD }
  }
  return { dated: true }
}

export type DmcOpenResult =
  | { kind: 'ok' }
  | { kind: 'locked'; message: string }
  | { kind: 'lookup_failed'; message: string }

/**
 * Non-admin write: the SA's DMC for the payroll period holding `date` must not be submitted/approved. Any lookup
 * error refuses (fail closed). Reads sa_payroll_dmcs joined to payroll_periods by the period's start/end dates
 * (lib/payroll/periods.ts columns; the window can exist twice, so ANY locked twin refuses, like the DB guard).
 * Keeps "could not look it up" (retryable) apart from "is locked" (permanent) so an offline replay can tell them apart.
 */
export async function checkDmcOpenDetailed(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any, saId: string | null, date: string,
): Promise<DmcOpenResult> {
  if (!saId) return { kind: 'lookup_failed', message: MSG_PERIOD_CHECK_FAILED }
  const { data, error } = await client
    .from('sa_payroll_dmcs')
    .select('review_status, submitted_at, payroll_periods!inner(start_date, end_date)')
    .eq('sa_id', saId)
    .lte('payroll_periods.start_date', date)
    .gte('payroll_periods.end_date', date)
  if (error || !Array.isArray(data)) return { kind: 'lookup_failed', message: MSG_PERIOD_CHECK_FAILED }
  return (data as { review_status: string | null; submitted_at: string | null }[]).some((d) => isDmcLocked(d))
    ? { kind: 'locked', message: MSG_VISIT_PERIOD_LOCKED }
    : { kind: 'ok' }
}

export type StoredVisit = { visit_date: string | null; end_date: string | null; start_time: string | null; end_time: string | null }

const hhmm = (t: string | null | undefined) => (t ? t.slice(0, 5) : null)

/**
 * Edit. Branches on the STORED row first. Returns the visit columns to patch (`patch`, possibly empty) or `{ error }`.
 *  - stored dated: all four fields required and valid; a non-admin may re-send them but not change any; never cleared.
 *  - stored legacy + admin: both dates optional (both = becomes dated, none = stays legacy; one = refused).
 *  - stored legacy + non-admin: any posted date is refused (times stay editable as before).
 * The > 6 h confirmation is only demanded when the span differs from the stored one, so an SA editing a rating on a
 * long, already-confirmed visit is not asked again.
 */
export function checkEditVisit(
  stored: StoredVisit, f: VisitFields, opts: { isAdmin: boolean; today: string },
): { patch: { visit_date?: string; end_date?: string } } | { error: string } {
  if (stored.visit_date) {
    const err = checkSpan(f, opts.today, false)
    if (err) return { error: err }
    const changed =
      f.visit_date !== stored.visit_date || f.end_date !== stored.end_date ||
      hhmm(f.start_time) !== hhmm(stored.start_time) || hhmm(f.end_time) !== hhmm(stored.end_time)
    if (changed && !opts.isAdmin) return { error: MSG_ADMIN_ONLY_CHANGE }
    if (changed) {
      const span = visitSpan(f)
      if (span && span.mins > VISIT_CONFIRM_MINS && !f.longConfirmed) return { error: MSG_CONFIRM_LONG }
    }
    // Non-admins never write the date columns (the DB guard would refuse any change anyway).
    return { patch: opts.isAdmin ? { visit_date: f.visit_date as string, end_date: f.end_date as string } : {} }
  }
  if (!f.visit_date && !f.end_date) return { patch: {} }
  if (!opts.isAdmin) return { error: MSG_ADMIN_ONLY_ADD }
  const err = checkSpan(f, opts.today, true)
  if (err) return { error: err }
  return { patch: { visit_date: f.visit_date as string, end_date: f.end_date as string } }
}

/**
 * Fixed copy for the guard trigger's refusals (SQLSTATE 42501 / 23514) and the span CHECK. Returns null when the error
 * is not about the visit fields, so the caller keeps its normal handling. Never returns the raw exception text.
 */
export function visitDbErrorMessage(error: { code?: string; message?: string } | null | undefined): string | null {
  if (!error) return null
  const code = error.code
  if (code !== '42501' && code !== '23514') return null
  const m = (error.message ?? '').toLowerCase()
  // The Detachment edit refusals first: their text also contains 'payroll period' / 'more than 7 days'.
  if (m.includes('this inspection is more than 7 days old')) return MSG_EDIT_TOO_OLD
  if (m.includes('this inspection is in a payroll period')) return MSG_EDIT_PERIOD_LOCKED
  if (m.includes('payroll period')) return MSG_VISIT_PERIOD_LOCKED
  if (m.includes('more than 7 days')) return MSG_VISIT_TOO_OLD
  if (m.includes('future')) return "A visit date can't be in the future."
  if (m.includes('only an admin')) return MSG_ADMIN_ONLY_CHANGE
  if (m.includes('visit_span_valid')) return MSG_SPAN_REFUSED
  return null
}

/**
 * The store trigger's two client refusals (20270102100100, SQLSTATE 23514) as fixed copy, never the raw text. Null = not one of them.
 * Both brands share the trigger text pattern; the caller passes its own "store not ours" copy.
 */
export function storeClientDbErrorMessage(error: { code?: string; message?: string } | null | undefined, notOurs: string): string | null {
  if (!error || error.code !== '23514') return null
  const m = (error.message ?? '').toLowerCase()
  if (m.includes('is not set up')) return MSG_CLIENT_NOT_SET_UP
  if (m.includes('does not belong to the client')) return notOurs
  return null
}

// The two client names the SP inspection forms file under. Reserved: clients.name is not unique and the earliest row of the name is the
// form's client, so renaming a client away from, or onto, one of these would stop (or silently re-point) every SP filing.
// updateClient (admin clients) refuses both; the store trigger (20270102100100) resolves the same names.
export const SP_INSPECTION_CLIENT_NAMES = ['McDonalds', 'Planet Sports'] as const
export function isReservedSpClientName(name: string | null | undefined): boolean {
  return (SP_INSPECTION_CLIENT_NAMES as readonly string[]).includes(name ?? '')
}

// The client row an SP inspection form (McDonalds / Planet Sports) files under: the EARLIEST row of that name by (created_at, id), because
// clients.name is not unique. The store trigger (20270102100100) resolves it the same way; the two actions and the four pages share this one query.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function spInspectionClient(supabase: any, name: (typeof SP_INSPECTION_CLIENT_NAMES)[number]) {
  // pii-read: open-columns — selects id and filters by name and age only
  return supabase.from('clients').select('id').eq('name', name)
    .order('created_at', { ascending: true }).order('id', { ascending: true }).limit(1).maybeSingle()
}
