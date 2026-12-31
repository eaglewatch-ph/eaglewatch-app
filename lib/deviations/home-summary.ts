/** Per-detachment authorized vs actual manhours (subset of DetDevBlock). */
export type DeviationBlockLike = {
  dsAuthHrs: number
  dsActualHrs: number
  nsAuthHrs: number
  nsActualHrs: number
  // Signed authorised TEMPORARY hours — augmentation (tenant-paid, +) or
  // temporary reduction (−). Optional so callers that haven't been upgraded
  // still type-check; falls back to 0 (no temp adjustment).
  dsTempHrs?: number
  nsTempHrs?: number
  /** Authorized, but no duty at all is recorded for the period (set for the supervisors portal only). */
  noHoursRecorded?: boolean
}

/** A block's shifts that are not counted yet (they have not finished). */
type PendingShifts = { dsPending?: boolean; nsPending?: boolean }

/**
 * Effective authorization per shift = permanent (billed) + signed temporary
 * (augmentation +, temporary reduction −). The temp figure is already the
 * per-date clamp(perm+temp,0) − clamp(perm,0) delta the loaders compute, so
 * this sum never goes below zero. Every over/under verdict compares actual
 * hours against THIS, never against dsAuthHrs/nsAuthHrs alone (owner
 * decision 2026-09-24); billed itself stays the permanent-only figure.
 */
export function effectiveAuthHrs(b: DeviationBlockLike): { ds: number; ns: number } {
  return { ds: b.dsAuthHrs + (b.dsTempHrs ?? 0), ns: b.nsAuthHrs + (b.nsTempHrs ?? 0) }
}

/**
 * Whether a block carries any authorization for the shown shifts, so its
 * deviation means something. True for permanent authorization (including one
 * a temporary reduction has taken to zero — the shortfall/excess against zero
 * is still a real verdict) AND for temporary-only authorization (no permanent
 * line, an approved augmentation on top).
 */
export function hasAuthorization(b: DeviationBlockLike, showDS = true, showNS = true): boolean {
  const eff = effectiveAuthHrs(b)
  const perm = (showDS ? b.dsAuthHrs : 0) + (showNS ? b.nsAuthHrs : 0)
  const effective = (showDS ? eff.ds : 0) + (showNS ? eff.ns : 0)
  return perm > 0.0001 || effective > 0.0001
}

/** The "not counted yet" sentence for the given blocks and shown shifts; null when none of them is waiting. */
export function pendingShiftNotice(blocks: readonly PendingShifts[], showDS = true, showNS = true): string | null {
  const day = showDS ? blocks.filter((b) => b.dsPending).length : 0
  const night = showNS ? blocks.filter((b) => b.nsPending).length : 0
  const stores = (n: number) => `${n} ${n === 1 ? 'store' : 'stores'}`
  const later = 'is added 2 hours after'
  if (day && night) {
    return `Yesterday's day shift at ${stores(day)} and last night's shift at ${stores(night)} are not counted yet: each ${later} it ends.`
  }
  if (day) return `Yesterday's day shift at ${stores(day)} is not counted yet: it ${later} the shift ends.`
  if (night) return `Last night's shift at ${stores(night)} is not counted yet: it ${later} the shift ends.`
  return null
}

export type DeviationFlag = {
  hasDeviation: boolean
  undermannedCount: number
}

// Ignore sub-hour rounding noise so a 0.001h deficit doesn't light the card.
const TOLERANCE_HRS = 0.01

/**
 * A detachment is "undermanned" when total actual rendered hours fall below
 * total authorized hours (day + night) for the period, judged against
 * PERMANENT + TEMPORARY authorization (owner decision 2026-09-24) so a
 * legitimate temporary reduction doesn't light this card. The card flags if
 * any detachment in scope is undermanned, mirroring the deviation page's red
 * `dev < -0.01` coloring (ManhoursDeviationView `devCls`).
 */
export function deriveDeviationFlag(blocks: DeviationBlockLike[]): DeviationFlag {
  let undermannedCount = 0
  for (const b of blocks) {
    if (b.noHoursRecorded) continue
    const eff = effectiveAuthHrs(b)
    const auth = eff.ds + eff.ns
    const actual = b.dsActualHrs + b.nsActualHrs
    if (actual < auth - TOLERANCE_HRS) undermannedCount += 1
  }
  return { hasDeviation: undermannedCount > 0, undermannedCount }
}
