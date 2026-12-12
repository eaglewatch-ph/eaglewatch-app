// Per-supervisor allowance health (green / yellow / red) + per-detachment
// rollup (worst-wins). Pure: no DB, unit-tested.
//
// Status rule per supervisor:
//   |excess_lacking / standard| ≤ 5%   → green
//   |excess_lacking / standard| ≤ 25%  → yellow
//   |excess_lacking / standard| >  25% → red
//   standard missing / zero / excess null → gray (cannot compute)
//
// Detachment rollup:
//   any red  → red
//   any yellow (and no red) → yellow
//   anything else → green (gray rows are ignored unless ALL are gray)

export type AllowanceStatus = 'green' | 'yellow' | 'red' | 'gray'

/**
 * Convert a `ReviewRow.standard` value (string | 'Pro-Rated' | null) into a
 * number, or null if it can't be parsed as a finite amount. Pro-Rated rows
 * (SIC Relievers) never yield a numeric standard, so they always end up gray
 * in the badge — which is correct, you can't grade a pro-rated row as
 * "5% off".
 */
export function standardToNumber(standard: string | null): number | null {
  if (!standard) return null
  if (standard === 'Pro-Rated') return null
  const cleaned = standard.replace(/[^\d.-]/g, '')
  if (!cleaned || cleaned === '-') return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

export function classifyAllowanceStatus(
  excessLacking: number | null,
  standard: number | null,
): AllowanceStatus {
  if (excessLacking === null) return 'gray'
  if (standard === null) return 'gray'
  if (standard === 0) return 'gray'
  const ratio = Math.abs(excessLacking) / Math.abs(standard)
  if (ratio <= 0.05) return 'green'
  if (ratio <= 0.25) return 'yellow'
  return 'red'
}

export function rollupDetachmentStatus(statuses: AllowanceStatus[]): AllowanceStatus {
  if (statuses.length === 0) return 'gray'
  if (statuses.some((s) => s === 'red')) return 'red'
  if (statuses.some((s) => s === 'yellow')) return 'yellow'
  if (statuses.some((s) => s === 'green')) return 'green'
  return 'gray'
}
