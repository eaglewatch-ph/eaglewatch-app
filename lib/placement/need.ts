import type { PoolFigures } from '@/lib/demand/relievers'

export interface NeedResult {
  need: number
  regularGap: number
  relieverGap: number
  source: 'live' | 'none'
  // Raw components for display ("required vs lacking"). Optional so existing
  // NeedResult literals / the 'none' default don't need them.
  requiredRegulars?: number
  onDutyRegulars?: number
  requiredRelievers?: number
  currentRelievers?: number
  /** Computed Mean Days Between Day-offs (MDDBDO); null when no ratio/denom. */
  mddbdo?: number | null
  mddbdoState?: PoolFigures['mddbdoState']
  /** Work-Rest ratio (e.g. "4:1") that drives the reliever math. */
  workRestRatio?: string | null
}

/**
 * Build a NeedResult from the POOLED live figures (spec §4; lib/detachments/coverage.ts → getCoverageForDetachments).
 * Guards short = max(0, -regularGap); relievers short = lackingRelievers (already floored once and net of the
 * pool's cushion).
 */
export function needFromPoolFigures(f: PoolFigures): NeedResult {
  const regularGap = Math.max(0, -f.regularGap)
  const relieverGap = f.lackingRelievers
  return {
    need: regularGap + relieverGap,
    regularGap,
    relieverGap,
    source: 'live',
    requiredRegulars: f.neededToday,
    onDutyRegulars: f.onDuty,
    requiredRelievers: f.relieversNeeded,
    currentRelievers: f.cushion,
    mddbdo: f.mddbdo,
    mddbdoState: f.mddbdoState,
    workRestRatio: f.k ? `${f.k}:1` : null,
  }
}
