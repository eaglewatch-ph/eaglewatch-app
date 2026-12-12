// lib/payroll/period-auto-close-run.ts
//
// The loader and the run behind the nightly payroll-period auto-close. The rule is the pure selectDuePeriods in
// ./period-auto-close. Order:
//   0. kill switch (app_settings payroll_period_auto_close_enabled, default ON; a failed read or an unrecognised
//      value closes nothing and reports the run degraded; disabled = skipped 'disabled')
//   1. read the Settings default; a FAILED read skips the run (nothing closes on a guessed value), a missing,
//      empty or invalid row is the documented default (5)
//   2. load the open periods that ended before today, plus the batches' overrides (a failed read throws: the
//      run is recorded as failed, nothing closes)
//   3. per due period: ONE database call (auto_close_payroll_period) that closes it only if it still has the
//      scanned facts (open, same end_date, same batch, same batch grace override, same raw Settings value) and
//      writes the system-actor audit row in the same transaction; 'changed' (edited, reopened, closed or its
//      grace configuration changed meanwhile) is judged again by the next night's scan
// Reopen stays manual: a reopened period is closed again by the next run once it is past its grace days.
//
// Logs: constant messages plus allowlisted ids (hard rule h14).

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { parseAutoCloseEnabled, type AutoCloseSetting } from '@/lib/detachments/auto-close-settings'
import {
  PAYROLL_PERIOD_AUTO_CLOSE_ENABLED_KEY,
  PAYROLL_PERIOD_GRACE_DAYS_KEY,
  parseGraceDaysSetting,
  selectDuePeriods,
  type BatchGraceRow,
  type OpenPeriodRow,
} from './period-auto-close'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sb = any

export type PeriodAutoCloseResult = {
  closed: number
  /** due when scanned, but edited, reopened or closed meanwhile when the close ran (judged again tomorrow night) */
  alreadyChanged: number
  /** the close itself failed (read again tomorrow night) */
  errors: number
  defaultGraceDays: number | null
  degraded: boolean
  degradedDetail?: string
  skipped?: 'settings_unreadable' | 'disabled'
}

const DETAIL_SETTING = 'The payroll-period grace-days setting could not be read; no period was closed.'
const DETAIL_ERRORS = 'Some payroll periods could not be closed; they will be retried tomorrow night.'
const DETAIL_SWITCH = 'The payroll-period auto-close switch could not be read; no period was closed.'
const DETAIL_SWITCH_INVALID = 'The payroll-period auto-close switch has an unrecognised value (use true or false); no period was closed.'

/** The kill switch: a missing / empty row is ON; a failed read or an unrecognised value is { ok: false } (close nothing). */
export async function readPeriodAutoCloseEnabled(sb: Sb): Promise<AutoCloseSetting> {
  try {
    const { data, error, status } = await sb
      .from('app_settings')
      .select('value')
      .eq('key', PAYROLL_PERIOD_AUTO_CLOSE_ENABLED_KEY)
      .maybeSingle()
    if (error || status === 0) {
      console.error('[payroll-period-auto-close] switch read failed', { error })
      return { ok: false, reason: 'unreadable' }
    }
    const parsed = parseAutoCloseEnabled((data as { value: string | null } | null)?.value)
    // Constant message, no value: the setting is free text.
    if (!parsed.ok) console.error('[payroll-period-auto-close] switch value not recognised; nothing closed')
    return parsed
  } catch (error) {
    console.error('[payroll-period-auto-close] switch read failed', { error })
    return { ok: false, reason: 'unreadable' }
  }
}

/** Settings default (days + the raw stored value, null when the row is missing), or null when the READ failed
 *  (a missing row = the documented default, never null). The raw value goes to the close call as a compare-and-swap. */
export async function readGraceDaysDefault(sb: Sb): Promise<{ days: number; raw: string | null } | null> {
  try {
    const { data, error, status } = await sb
      .from('app_settings')
      .select('value')
      .eq('key', PAYROLL_PERIOD_GRACE_DAYS_KEY)
      .maybeSingle()
    // A network failure can resolve as { error: null, status: 0 }: unknown, not "row missing".
    if (error || status === 0) {
      console.error('[payroll-period-auto-close] setting read failed', { error })
      return null
    }
    const raw = (data as { value: string | null } | null)?.value ?? null
    return { days: parseGraceDaysSetting(raw), raw }
  } catch (error) {
    console.error('[payroll-period-auto-close] setting read failed', { error })
    return null
  }
}

/** Open periods that ended before `today` (a due period always did: grace days are >= 0) and every batch's override. THROWS on a failed read. */
export async function loadOpenPeriodsAndBatches(
  sb: Sb,
  today: string,
): Promise<{ periods: OpenPeriodRow[]; batches: BatchGraceRow[] }> {
  const periods = await fetchAllRows<OpenPeriodRow>(() =>
    sb.from('payroll_periods').select('id, status, end_date, batch_id').eq('status', 'open').lt('end_date', today),
  )
  const batches = await fetchAllRows<BatchGraceRow>(() =>
    sb.from('payroll_batches').select('id, period_close_grace_days'),
  )
  return { periods, batches }
}

export async function runPeriodAutoClose(sb: Sb, today: string): Promise<PeriodAutoCloseResult> {
  const result: PeriodAutoCloseResult = {
    closed: 0, alreadyChanged: 0, errors: 0, defaultGraceDays: null, degraded: false,
  }
  const sw = await readPeriodAutoCloseEnabled(sb)
  if (!sw.ok) {
    return {
      ...result, degraded: true,
      degradedDetail: sw.reason === 'invalid' ? DETAIL_SWITCH_INVALID : DETAIL_SWITCH,
      skipped: 'settings_unreadable',
    }
  }
  if (!sw.enabled) return { ...result, skipped: 'disabled' }
  const defaultGrace = await readGraceDaysDefault(sb)
  if (defaultGrace === null) {
    return { ...result, degraded: true, degradedDetail: DETAIL_SETTING, skipped: 'settings_unreadable' }
  }
  const defaultDays = defaultGrace.days
  result.defaultGraceDays = defaultDays

  const { periods, batches } = await loadOpenPeriodsAndBatches(sb, today)
  const due = selectDuePeriods(periods, batches, defaultDays, today)

  for (const p of due) {
    try {
      const { data, error } = await sb.rpc('auto_close_payroll_period', {
        p_id: p.id,
        p_expected_end: p.end_date,
        p_expected_batch: p.batch_id,
        p_grace_days: p.graceDays,
        p_expected_batch_grace: p.batchGraceOverride,
        p_expected_default_raw: defaultGrace.raw,
      })
      if (error) throw error
      if (data === 'closed') result.closed++
      else if (data === 'changed') result.alreadyChanged++
      else throw new Error('unexpected outcome')
    } catch (error) {
      console.error('[payroll-period-auto-close] close failed', { periodId: p.id, error })
      result.errors++
    }
  }

  if (result.errors > 0) {
    result.degraded = true
    result.degradedDetail = DETAIL_ERRORS
  }
  return result
}
