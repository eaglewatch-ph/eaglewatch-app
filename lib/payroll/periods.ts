// Period lookup + 2027+ rule computation for Eaglewatch payroll batches.
// Spec: docs/superpowers/specs/2026-05-27-dar-dashboard-overhaul-design.md § 5.1
//
// Column names match the existing payroll_periods table (start_date / end_date),
// not the cutoff_start / cutoff_end names the brainstorm assumed.

import { snapToWorkingDay, addWorkingDays } from './pht-working-days';
import { addDaysPHT } from '@/lib/datetime/pht';

export type Half = 'first' | 'second';

export type CutoffRange = {
  start_date: string; // 'YYYY-MM-DD'
  end_date:   string;
};

export type ComputedPeriod = CutoffRange & {
  dmc_submission_date:  string;
  payroll_release_date: string;
};

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function ymd(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function lastDayOfMonth(year: number, month: number): number {
  // month is 1-indexed
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function addMonths(year: number, month: number, delta: number): { year: number; month: number } {
  const m0 = month - 1 + delta;
  const newYear = year + Math.floor(m0 / 12);
  const newMonth = ((m0 % 12) + 12) % 12 + 1;
  return { year: newYear, month: newMonth };
}

/**
 * Returns the cut-off date range for a given batch + year + month + half.
 *
 * - B1 and B2 (SA): 1–15 / 16–end_of_month (identical cutoff windows; only their
 *   DMC submission + payroll release dates differ — see computePeriodForBatch)
 * - B3 through B15: N to N+14 / N+15 to (N−1) of next month, where N = batchNumber
 *
 * Safe to call for any batchNumber 1-15. computePeriodForBatch handles B2 separately.
 */
export function cutoffRangeForBatch(
  batchNumber: number,
  year: number,
  month: number, // 1-indexed
  half: Half,
): CutoffRange {
  if (batchNumber === 1 || batchNumber === 2) {
    if (half === 'first') {
      return { start_date: ymd(year, month, 1), end_date: ymd(year, month, 15) };
    }
    return {
      start_date: ymd(year, month, 16),
      end_date:   ymd(year, month, lastDayOfMonth(year, month)),
    };
  }

  const N = batchNumber;
  if (half === 'first') {
    return {
      start_date: ymd(year, month, N),
      end_date:   ymd(year, month, N + 14),
    };
  }
  const next = addMonths(year, month, 1);
  return {
    start_date: ymd(year, month, N + 15),
    end_date:   ymd(next.year, next.month, N - 1),
  };
}

/**
 * Computes a full period (cut-off + DMC + release) from the rule.
 * Use the seeded payroll_periods table for known years; this is the
 * 2027+ rule-based fallback when no seed exists.
 *
 * Rule for batches 1, 3-15:
 *   - cutoff range from cutoffRangeForBatch
 *   - DMC = snapToWorkingDay(end_date + 1)
 *   - Release = addWorkingDays(DMC, 3)
 *
 * Throws for batchNumber=2 (SA) because its DMC + release offsets are
 * per-period and don't match this rule (cutoff range is the same as B1
 * though — see cutoffRangeForBatch). B2 requires the seeded table or a
 * manual import.
 */
export function computePeriodForBatch(
  batchNumber: number,
  year: number,
  month: number,
  half: Half,
): ComputedPeriod {
  if (batchNumber === 2) {
    throw new Error(
      'computePeriodForBatch: B2 (SA) does not follow the rule; use seeded data or manual import.',
    );
  }
  const range = cutoffRangeForBatch(batchNumber, year, month, half);
  const dayAfterCutoff = addDaysPHT(range.end_date, 1);
  const dmc = snapToWorkingDay(dayAfterCutoff);
  const release = addWorkingDays(dmc, 3);
  return {
    ...range,
    dmc_submission_date:  dmc,
    payroll_release_date: release,
  };
}

const MONTH_ABBREV = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

/**
 * Formats a deadline date with relative offset for dashboard display.
 *   "Jun 4 — in 5d"       · future
 *   "Today"               · same day
 *   "Tomorrow"            · 1 day future
 *   "May 28 — overdue 2d" · past
 */
export function formatDeadlineCountdown(deadline: string, today: string): string {
  const d = new Date(deadline + 'T12:00:00Z');
  const t = new Date(today + 'T12:00:00Z');
  const diffMs = d.getTime() - t.getTime();
  const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));

  const monthAbbrev = MONTH_ABBREV[d.getUTCMonth()];
  const day = d.getUTCDate();
  const label = `${monthAbbrev} ${day}`;

  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Tomorrow';
  if (diffDays > 1) return `${label} — in ${diffDays}d`;
  return `${label} — overdue ${Math.abs(diffDays)}d`;
}

/**
 * The fallback half-month periods (1st–15th, 16th–end) used when a page finds
 * no seeded `payroll_periods` rows: `count` periods, newest first, starting
 * with the one that contains `today` (a PHT 'YYYY-MM-DD', i.e. `todayPHT()`).
 *
 * Takes `today` as a string on purpose. Five pages each carried a private
 * copy that read `new Date().getFullYear()/getMonth()/getDate()` — the HOST
 * zone, which is UTC on Vercel — so from 00:00 to 08:00 PHT on the 1st and
 * 16th they opened the period that had just closed.
 */
export function halfMonthPeriodsThrough(
  today: string,
  count: number,
): { id: string; start_date: string; end_date: string }[] {
  const out: { id: string; start_date: string; end_date: string }[] = [];
  const [ty, tm, td] = today.split('-').map(Number);
  let y = ty, m = tm, second = td >= 16;
  for (let i = 0; i < count; i++) {
    const mm = String(m).padStart(2, '0');
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    if (second) out.push({ id: `${y}-${mm}-2`, start_date: `${y}-${mm}-16`, end_date: `${y}-${mm}-${lastDay}` });
    else        out.push({ id: `${y}-${mm}-1`, start_date: `${y}-${mm}-01`, end_date: `${y}-${mm}-15` });
    if (second) { second = false; } else { second = true; m--; if (m === 0) { m = 12; y--; } }
  }
  return out;
}
