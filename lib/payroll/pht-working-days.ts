// PHT working-day arithmetic. All dates are 'YYYY-MM-DD' strings in PHT.
// A working day is Monday to Friday; public holidays are not tracked.

import { addDaysPHT, dayOfWeekPHT } from '@/lib/datetime/pht';

// Noon-UTC anchored (CLAUDE.md invariant #5) for a stable DOW / shift across timezones and engines.
const dowOfDate = dayOfWeekPHT;
const addDays = addDaysPHT;

export function isWorkingDay(dateStr: string): boolean {
  const dow = dowOfDate(dateStr);
  return dow !== 0 && dow !== 6; // not Sunday / Saturday
}

export function snapToWorkingDay(dateStr: string): string {
  let cursor = dateStr;
  while (!isWorkingDay(cursor)) {
    cursor = addDays(cursor, 1);
  }
  return cursor;
}

export function addWorkingDays(dateStr: string, n: number): string {
  if (n === 0) return dateStr;
  let cursor = dateStr;
  let added = 0;
  while (added < n) {
    cursor = addDays(cursor, 1);
    if (isWorkingDay(cursor)) added += 1;
  }
  return cursor;
}
