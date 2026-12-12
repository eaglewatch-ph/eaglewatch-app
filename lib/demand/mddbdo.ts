// MDDBDO (Mean Days Between Day-offs) — shared formula + compliance state.
//
// Mirrors the supervisor roster Section VI (ManpowerMatrix) and the cluster
// math in lib/demand/totals.ts. Lower is better; target ≤ K.
//
//   MDDBDO = R / (A + W/K)
//     R = required regulars (peak DS + peak NS across the week)
//     A = positive on-duty cushion = max(0, onDuty − requiredManpower)
//     W = guards on day-off today (today's DOW IDOF reductions)
//     K = work-rest ratio (regular part of reliever_ratio, e.g. 4 for "4:1")
//
// Compliance tiers: value ≤ K → compliant (green); ≤ K+0.5 → warning (amber);
// otherwise non-compliant (red); a zero denominator (understaffed / no ratio)
// → undefined (slate, "insufficient data").

export type MddbdoState = 'compliant' | 'warning' | 'noncompliant' | 'undefined'

/** Regular part of a "reg:rel" ratio like "4:1" → 4. Falls back to 1. */
export function relieverRatioRegular(ratio: string | null | undefined): number {
  const m = (ratio ?? '').match(/^\s*(\d+)\s*:/)
  const n = m ? parseInt(m[1], 10) : NaN
  return Number.isFinite(n) && n > 0 ? n : 1
}

export interface MddbdoInputs {
  R: number
  A: number
  W: number
  K: number
}

export function computeMddbdo({ R, A, W, K }: MddbdoInputs): number | null {
  const denom = K > 0 ? A + W / K : 0
  return denom > 0 ? R / denom : null
}

export function mddbdoState(value: number | null, K: number): MddbdoState {
  if (value === null) return 'undefined'
  if (value <= K) return 'compliant'
  if (value <= K + 0.5) return 'warning'
  return 'noncompliant'
}
