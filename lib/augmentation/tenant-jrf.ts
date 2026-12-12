// lib/augmentation/tenant-jrf.ts
//
// Pure validation for the tenant + JRF (Job Request Form) fields on an
// augmentation report. Mirrors the DB CHECKs added in
// supabase/migrations/20260925100000_augmentation_tenant_jrf.sql
// (augmentation_reports_tenant_name_check / _jrf_signed_on_check) so a bad
// value is rejected with a friendly message before it ever reaches Postgres.
//
// Both fields are OPTIONAL — decision 1 of that migration: not every
// detachment uses JRFs, and a blank tenant is normal. Never treat a blank
// as an error here or anywhere downstream.

import { addDaysPHT } from '@/lib/datetime/pht'

export const TENANT_NAME_MAX_LEN = 120
export const JRF_MIN_DATE = '2000-01-01'
// See the migration's CHECK comment: this bound is a typo net (catches a
// fat-fingered year), not a real ordering rule — a JRF is routinely signed
// well AFTER report_date (even after the whole deployment has ended).
export const JRF_MAX_LOOKAHEAD_DAYS = 366

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
// Mirrors Postgres's POSIX `[[:cntrl:]]` class (C0 controls U+0000-U+001F +
// DEL U+007F, and the C1 range U+0080-U+009F) — see the DB CHECK
// (augmentation_reports_tenant_name_check). JS .trim() already strips a
// LEADING/TRAILING tab/newline/NBSP (ECMAScript whitespace), so those
// normalize to NULL before this ever runs; this catches a control character
// left in the MIDDLE of the string, which trim() cannot reach.
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/

/** True when `s` (already matched by DATE_RE) is a real calendar date —
 *  DATE_RE checks shape only, so '2026-02-30' or '2026-13-01' pass it and
 *  would otherwise only fail at the Postgres `date` cast with a raw error.
 *  Noon-anchored UTC (invariant #5): a bogus day/month rolls Date forward
 *  into the next month, so round-tripping through toISOString() and
 *  comparing back to the input catches it. */
function isValidCalendarDate(s: string): boolean {
  const d = new Date(s + 'T12:00:00Z')
  if (Number.isNaN(d.getTime())) return false
  return d.toISOString().slice(0, 10) === s
}

export type FieldValidation<T> = { ok: true; value: T } | { ok: false; error: string }

/** '' / whitespace-only / null / undefined all normalize to NULL — matches
 *  the DB CHECK (btrim non-empty) and set_augmentation_report_tenant_jrf's
 *  own NULLIF(btrim(...), '') normalization. */
export function validateTenantName(raw: string | null | undefined): FieldValidation<string | null> {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return { ok: true, value: null }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: 'Tenant name cannot contain tabs, newlines, or other control characters.' }
  }
  if (trimmed.length > TENANT_NAME_MAX_LEN) {
    return { ok: false, error: `Tenant name must be ${TENANT_NAME_MAX_LEN} characters or fewer.` }
  }
  return { ok: true, value: trimmed }
}

/** `reportDate` (YYYY-MM-DD) bounds the upper end only — see JRF_MAX_LOOKAHEAD_DAYS. */
export function validateJrfSignedOn(
  raw: string | null | undefined,
  reportDate: string,
): FieldValidation<string | null> {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return { ok: true, value: null }
  if (!DATE_RE.test(trimmed) || !isValidCalendarDate(trimmed)) {
    return { ok: false, error: 'Invalid JRF signed date.' }
  }
  if (trimmed < JRF_MIN_DATE) {
    return { ok: false, error: `JRF signed date must be on or after ${JRF_MIN_DATE}.` }
  }
  const max = addDaysPHT(reportDate, JRF_MAX_LOOKAHEAD_DAYS)
  if (trimmed > max) {
    return { ok: false, error: 'JRF signed date is too far in the future — check the year.' }
  }
  return { ok: true, value: trimmed }
}
