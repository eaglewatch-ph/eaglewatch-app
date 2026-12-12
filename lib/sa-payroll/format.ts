// Client-safe duration display helpers for the SA payroll ledger.
// No server imports — both RSC pages and 'use client' grids use these.

/** 740 → "12h 20m" · 720 → "12h" · 45 → "45m" · 0 → "0h" */
export function formatMins(mins: number): string {
  const m = Math.max(0, Math.round(mins))
  const h = Math.floor(m / 60)
  const r = m % 60
  if (h === 0 && r === 0) return '0h'
  if (h === 0) return `${r}m`
  if (r === 0) return `${h}h`
  return `${h}h ${r}m`
}

/** Minutes → decimal hours for the sa_payroll_dmcs numeric columns. */
export function minsToHoursDecimal(mins: number, dp: number = 2): number {
  const f = 10 ** dp
  return Math.round((mins / 60) * f) / f
}
