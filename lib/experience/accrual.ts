// lib/experience/accrual.ts
/**
 * Years of service the standing roster adds each month simply by staying —
 * one more month of tenure per member.
 *
 * This is the term that reconciles the Experience page's two rows: row 1's
 * "Total experience" is a STOCK that includes accrual by construction (each
 * month-end reconstruction re-measures everyone's tenure as of that date),
 * while row 2's "Net change from churn" is a FLOW that deliberately excludes
 * it (joiners minus leavers, nothing else). At today's headcount accrual is
 * an order of magnitude larger than net churn, which is why Total experience
 * climbs in months the net tile reads as a loss. Both are correct; without
 * naming the missing term the two rows simply look contradictory, so the KPI
 * hints quote this figure.
 *
 * `counted` is the tenure-KNOWN membership (`StockKpis.counted`) — the same
 * population the Total-experience tile sums over, so the two agree; guards
 * with unknown tenure are excluded from both.
 *
 * Returns null below one member (an empty detachment filter): "0.0 yrs a
 * month" would read as a measured claim rather than "nothing to measure".
 */
export function accrualYearsPerMonth(counted: number): number | null {
  if (!Number.isFinite(counted) || counted < 1) return null
  return counted / 12
}
