// lib/uir/late-filing.ts
// Pure helpers for the "Filed late" marker and the filing-time stamp. No clock reads: callers pass the instants.
import { addDaysPHT, diffDaysPHT, phtDateOf } from '@/lib/datetime/pht'

const validInstant = (iso: string | null | undefined): iso is string =>
  typeof iso === 'string' && iso !== '' && !Number.isNaN(new Date(iso).getTime())

/**
 * Manila calendar days between the incident and the filing (0 = same day). `filedIso` is `filed_at ?? created_at` (the
 * caller coalesces: `filed_at` is the guard's Submit tap, which survives an offline replay; `created_at` is when the
 * server received it). Missing or unparsable input ⇒ null (no marker).
 */
export function filedDaysAfterIncident(
  incidentIso: string | null | undefined,
  filedIso: string | null | undefined,
): number | null {
  if (!validInstant(incidentIso) || !validInstant(filedIso)) return null
  return diffDaysPHT(phtDateOf(incidentIso), phtDateOf(filedIso))
}

/** Late = more than one Manila day after the incident (the same or the next Manila day is on time). */
export function isFiledLate(days: number | null): boolean {
  return days !== null && days > 1
}

export type LateFilingMarker =
  | { kind: 'late'; filedDays: number; receivedDays: number | null; usedServerTime: boolean }
  | { kind: 'synced-late'; filedDays: number; receivedDays: number }
  | null

/**
 * Which marker a UIR row shows. `filed_at` is client-supplied (the Submit tap, kept through an offline replay), so it is
 * never the only evidence: when it says "on time" but the server received the UIR more than one Manila day after the
 * incident, the row shows "synced-late" with both times instead of nothing. A backdated `filed_at` therefore stays
 * visible to the reviewer. Rows without `filed_at` (pre-column) are judged on `created_at` and say so.
 */
export function lateFilingMarker(
  incidentIso: string | null | undefined,
  filedIso: string | null | undefined,
  createdIso: string | null | undefined,
): LateFilingMarker {
  const hasFiled = validInstant(filedIso)
  const receivedDays = filedDaysAfterIncident(incidentIso, createdIso)
  const filedDays = filedDaysAfterIncident(incidentIso, hasFiled ? filedIso : createdIso)
  if (filedDays === null) return null
  if (isFiledLate(filedDays)) return { kind: 'late', filedDays, receivedDays, usedServerTime: !hasFiled }
  if (hasFiled && receivedDays !== null && isFiledLate(receivedDays)) return { kind: 'synced-late', filedDays, receivedDays }
  return null
}

/**
 * The instant a guard tapped Submit, as an ISO string: the device clock corrected by the confirmed server offset when one is
 * known (a wrong phone clock would otherwise mis-stamp the filing). `nowMs` is the device `Date.now()` read in the submit
 * handler; the server trigger still clamps anything future or older than the offline queue window.
 */
export function captureFiledAtIso(nowMs: number, confirmedOffsetMs: number | null): string {
  return new Date(nowMs + (confirmedOffsetMs ?? 0)).toISOString()
}

const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/

/** Server-side check of the posted `filed_at`: a real ISO-8601 instant that names its zone ⇒ normalised ISO, anything
 *  else ⇒ null (the field is then omitted and the insert trigger stamps now()). */
export function parseFiledAt(raw: unknown): string | null {
  if (typeof raw !== 'string' || !ISO_WITH_ZONE.test(raw)) return null
  // V8 rolls 2026-02-30 over to March and reads T24:00 as the next day: insist the written parts are real.
  const ymd = raw.slice(0, 10)
  try { if (addDaysPHT(ymd, 0) !== ymd) return null } catch { return null } // month 13 and the like throw
  if (Number(raw.slice(11, 13)) > 23 || Number(raw.slice(14, 16)) > 59) return null
  const ms = new Date(raw).getTime()
  if (Number.isNaN(ms)) return null
  const d = new Date(ms)
  return d.getUTCFullYear() >= 1970 && d.getUTCFullYear() <= 9999 ? d.toISOString() : null
}
