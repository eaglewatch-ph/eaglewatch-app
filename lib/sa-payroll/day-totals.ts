// lib/sa-payroll/day-totals.ts
//
// The pay numbers the day page DISPLAYS, derived from the same strict LedgerSummary slice that the day fingerprint hashes (sliceLedgerForDay), so a
// number on screen can never differ from what a tick covers. Same definitions as the payroll grid's per-day ledger (grid-builder.ts dailyLedger):
// workedMins = the day's duty minutes; mcdo / operation / admin = minutes of activities that START on that PHT day. Pure.

import type { LedgerSummary } from './duty-ledger'
import { sliceLedgerForDay } from './day-fingerprint'

export type DailyTotals = { workedMins: number; mcdo: number; operation: number; admin: number }

export function dailyTotalsFromSummary(summary: LedgerSummary, workDate: string): DailyTotals {
  const { totals } = sliceLedgerForDay(summary, workDate)
  return { workedMins: totals.dutyMins, mcdo: totals.bucketMins.mcdo, operation: totals.bucketMins.operation, admin: totals.bucketMins.admin }
}
