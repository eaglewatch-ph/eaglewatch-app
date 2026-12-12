// lib/payroll/period-auto-close.ts
//
// The nightly auto-close rule for payroll periods (cron: app/api/cron/payroll-period-auto-close; the loader and
// the run are lib/payroll/period-auto-close-run.ts). An OPEN period is due when today (PHT) is past its
// end_date plus its grace days: end 6 Nov with 5 grace days stays open through 11 Nov and closes on the 12 Nov run.
//
// Grace days = the period's batch override (payroll_batches.period_close_grace_days) ?? the Settings default
// (app_settings payroll_period_auto_close_grace_days, 5 when the row is missing, empty or not a whole number 0-60).
// A period with no batch uses the default. Dates are 'YYYY-MM-DD' PHT calendar dates (invariant #5, #14).

import { addDaysPHT } from '@/lib/datetime/pht'

export const PAYROLL_PERIOD_GRACE_DAYS_KEY = 'payroll_period_auto_close_grace_days'
/** Kill switch (app_settings; default ON; same parsing as detachment_auto_close_enabled, lib/detachments/auto-close-settings.ts). */
export const PAYROLL_PERIOD_AUTO_CLOSE_ENABLED_KEY = 'payroll_period_auto_close_enabled'
export const PAYROLL_PERIOD_GRACE_DAYS_DEFAULT = 5
export const PAYROLL_PERIOD_GRACE_DAYS_MIN = 0
export const PAYROLL_PERIOD_GRACE_DAYS_MAX = 60

export type OpenPeriodRow = { id: string; status: string; end_date: string; batch_id: string | null }
export type BatchGraceRow = { id: string; period_close_grace_days: number | null }
/** batchGraceOverride: the batch's override as scanned (null = none), so the close can confirm it is unchanged. */
export type DuePeriod = { id: string; end_date: string; batch_id: string | null; graceDays: number; batchGraceOverride: number | null }

/** A whole number 0-60, else null. Accepts a number or a numeric string (an app_settings value). */
function wholeDays(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string' && raw.trim() === '') return null
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isInteger(n)) return null
  if (n < PAYROLL_PERIOD_GRACE_DAYS_MIN || n > PAYROLL_PERIOD_GRACE_DAYS_MAX) return null
  return n
}

/** The Settings default for a stored value: the documented default (5) when missing, empty or invalid. */
export function parseGraceDaysSetting(raw: string | null | undefined): number {
  return wholeDays(raw) ?? PAYROLL_PERIOD_GRACE_DAYS_DEFAULT
}

/** The batch form's input: blank = null (use the Settings default); anything but a whole number 0-60 is invalid. */
export function parseBatchGraceInput(
  raw: FormDataEntryValue | null,
): { ok: true; value: number | null } | { ok: false } {
  const text = raw === null ? '' : String(raw).trim()
  if (text === '') return { ok: true, value: null }
  if (!/^\d+$/.test(text)) return { ok: false }
  const n = wholeDays(text)
  return n === null ? { ok: false } : { ok: true, value: n }
}

/** PURE. The open periods that are due for closing on `today` (PHT). */
export function selectDuePeriods(
  periods: OpenPeriodRow[],
  batches: BatchGraceRow[],
  defaultDays: number,
  today: string,
): DuePeriod[] {
  const override = new Map<string, number>()
  for (const b of batches) {
    const days = wholeDays(b.period_close_grace_days)
    if (days !== null) override.set(b.id, days)
  }
  const due: DuePeriod[] = []
  for (const p of periods) {
    if (p.status !== 'open') continue
    const batchGraceOverride = (p.batch_id ? override.get(p.batch_id) : undefined) ?? null
    const graceDays = batchGraceOverride ?? defaultDays
    if (today > addDaysPHT(p.end_date, graceDays)) {
      due.push({ id: p.id, end_date: p.end_date, batch_id: p.batch_id, graceDays, batchGraceOverride })
    }
  }
  return due
}
