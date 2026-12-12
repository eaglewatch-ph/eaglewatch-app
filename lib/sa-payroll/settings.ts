// lib/sa-payroll/settings.ts
// SA payroll ledger settings — key constants, pure parsers, and a
// single-round-trip reader. Pattern mirrors lib/ddo/settings.ts.

import type { SupabaseClient } from '@supabase/supabase-js'
import * as Sentry from '@sentry/nextjs'
import type { LedgerSettings } from './duty-ledger'
import { LedgerUnavailableError } from './ledger-errors'
import { readFailed } from './read-failed'

export const SA_PAYROLL_REGULAR_DUTY_HOURS_KEY = 'sa_payroll_regular_duty_hours'
export const SA_PAYROLL_POINT_EVENT_CREDIT_MINS_KEY = 'sa_payroll_point_event_credit_mins'
export const SA_PAYROLL_IDLE_MIN_GAP_MINS_KEY = 'sa_payroll_idle_min_gap_mins'

export const SA_PAYROLL_REGULAR_DUTY_HOURS_DEFAULT = 12
export const SA_PAYROLL_POINT_EVENT_CREDIT_MINS_DEFAULT = 60
export const SA_PAYROLL_IDLE_MIN_GAP_MINS_DEFAULT = 0 // 0 = off

function parseIntInRange(
  raw: string | null | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (raw === null || raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  const i = Math.round(n)
  if (i < min || i > max) return fallback
  return i
}

/** Regular duty length in hours (1–24); beyond it = overtime. */
export function parseRegularDutyHours(raw: string | null | undefined): number {
  return parseIntInRange(raw, 1, 24, SA_PAYROLL_REGULAR_DUTY_HOURS_DEFAULT)
}

/** Active-time credit for timestamp-only events, minutes (0–240). */
export function parsePointEventCreditMins(raw: string | null | undefined): number {
  return parseIntInRange(raw, 0, 240, SA_PAYROLL_POINT_EVENT_CREDIT_MINS_DEFAULT)
}

/** Only uncovered gaps ≥ this count as idle, minutes (0–240; 0 = off). */
export function parseIdleMinGapMins(raw: string | null | undefined): number {
  return parseIntInRange(raw, 0, 240, SA_PAYROLL_IDLE_MIN_GAP_MINS_DEFAULT)
}

export const SA_PAYROLL_OPEN_DUTY_NUDGE_HOURS_KEY = 'sa_payroll_open_duty_nudge_hours'
export const SA_PAYROLL_OPEN_DUTY_NUDGE_HOURS_DEFAULT = 14

/** Open duty (unpaired Start / orphan End) older than this many hours → nudge the SA (1–72). */
export function parseOpenDutyNudgeHours(raw: string | null | undefined): number {
  return parseIntInRange(raw, 1, 72, SA_PAYROLL_OPEN_DUTY_NUDGE_HOURS_DEFAULT)
}

/** Thrown by the single-key readers below when the read failed (constant text: the cause is the client's, never shown). */
const SETTING_READ_FAILED = 'sa-payroll setting read failed'

/** Single-key read for the nudge cron (not part of LedgerSettings). THROWS on a failed read. */
export async function getOpenDutyNudgeHours(supabase: SupabaseClient): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error, status } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', SA_PAYROLL_OPEN_DUTY_NUDGE_HOURS_KEY)
    .maybeSingle()
  // A failed read (error, or a network failure that resolves as status 0) is unknown, never "key unset" -> default.
  if (readFailed({ error, status })) throw new Error(SETTING_READ_FAILED)
  return parseOpenDutyNudgeHours(data?.value)
}

export const SA_PAYROLL_IDLE_ANOMALY_PCT_KEY = 'sa_payroll_idle_anomaly_pct'
export const SA_PAYROLL_IDLE_ANOMALY_PCT_DEFAULT = 60

/** Idle % at/above which the anomaly card flags an SA (0–100; 0 = off). */
export function parseIdleAnomalyPct(raw: string | null | undefined): number {
  return parseIntInRange(raw, 0, 100, SA_PAYROLL_IDLE_ANOMALY_PCT_DEFAULT)
}

/** Single-key read for the idle anomaly rule (insight-only, not a LedgerSettings input). */
export async function getIdleAnomalyPct(supabase: SupabaseClient): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error, status } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', SA_PAYROLL_IDLE_ANOMALY_PCT_KEY)
    .maybeSingle()
  // Same contract as getOpenDutyNudgeHours: a failed read throws, it is not the default 60 (nor "off").
  if (readFailed({ error, status })) throw new Error(SETTING_READ_FAILED)
  return parseIdleAnomalyPct(data?.value)
}

const ALL_KEYS = [
  SA_PAYROLL_REGULAR_DUTY_HOURS_KEY,
  SA_PAYROLL_POINT_EVENT_CREDIT_MINS_KEY,
  SA_PAYROLL_IDLE_MIN_GAP_MINS_KEY,
]

/**
 * `settingsFallback: true` is present ONLY when a non-strict read failed and the values are the
 * built-in defaults (12 / 60 / 0), not what is configured. It is absent on every good read, so a
 * good result is byte-identical to before. Strict loaders throw instead and never carry it.
 */
export type SaPayrollLedgerSettingsResult = LedgerSettings & { settingsFallback?: true }

export async function getSaPayrollLedgerSettings(
  supabase: SupabaseClient,
  opts: { strict?: boolean } = {},
): Promise<SaPayrollLedgerSettingsResult> {
  let data: unknown
  let error: unknown
  let status: number | undefined
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;({ data, error, status } = await (supabase as any)
      .from('app_settings')
      .select('key, value')
      .in('key', ALL_KEYS))
  } catch (e) {
    // A client that throws (network, abort) is as unknown as one that returns an error.
    // Non-strict callers keep the old behaviour: the throw propagates.
    if (opts.strict) throw new LedgerUnavailableError('settings', e)
    throw e
  }
  // Strict (Submit / approval re-check): an unreadable settings row would hash
  // and compute the DEFAULTS, i.e. different pay — unknown, not default.
  // A network failure resolves as status 0 with no error: it is just as unreadable.
  const failed = readFailed({ error, status })
  if (failed && opts.strict) throw new LedgerUnavailableError('settings', error)
  // Non-strict: an unreadable settings row still degrades to the defaults (digest / bulk callers
  // keep working), but no longer silently — log it and tell the caller the values are a fallback.
  const settingsFallback = failed
  if (settingsFallback) {
    console.error('[sa-payroll/settings] app_settings read failed; using default ledger settings', { error })
    try {
      Sentry.addBreadcrumb({ category: 'sa-payroll.settings', message: 'fallback-to-defaults', level: 'warning' })
    } catch { /* best effort — an observability call must never fail the read */ }
  }
  const map = new Map(
    ((data ?? []) as Array<{ key: string; value: string }>).map((r) => [r.key, r.value]),
  )
  return {
    regularDutyHours: parseRegularDutyHours(map.get(SA_PAYROLL_REGULAR_DUTY_HOURS_KEY)),
    pointEventCreditMins: parsePointEventCreditMins(map.get(SA_PAYROLL_POINT_EVENT_CREDIT_MINS_KEY)),
    idleMinGapMins: parseIdleMinGapMins(map.get(SA_PAYROLL_IDLE_MIN_GAP_MINS_KEY)),
    ...(settingsFallback ? { settingsFallback: true as const } : {}),
  }
}
