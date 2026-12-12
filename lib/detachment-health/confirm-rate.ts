// lib/detachment-health/confirm-rate.ts
//
// Pure helper for the DTR confirmation-rate KPI. The DB reads (dtr_entries
// scoped by detachment + current payroll period) live in the card; this
// file isolates the percent math for unit tests.

export function computeConfirmRate(
  confirmedCount: number,
  totalCount: number,
): number | null {
  if (totalCount === 0) return null
  return Math.round((confirmedCount / totalCount) * 100)
}
