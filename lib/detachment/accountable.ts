// lib/detachment/accountable.ts
//
// Who answers for a detachment's paperwork?
//
// The on-site chain of command (ON_SITE_COMMAND_POSITIONS) is the guard-facing
// "who to report to" list, and it deliberately excludes 'Security Assistant' —
// a roving SA covering ~20 single-post stores is not someone a guard reports
// to on site. But for ADMIN-facing accountability (e.g. "whose DTR
// confirmations are pending"), the assigned SA IS the accountable party when
// no on-site command exists: 164 of the org's McDonald's / Planet Sports
// single-post sites have no chain of command BY DESIGN, and their paperwork is
// owned by the roving SA assigned in `detachment_supervisors`.
//
// Hence this helper, distinct from ON_SITE_COMMAND_POSITIONS on purpose:
// highest-ranking command row → else the assigned Security Assistant → else
// nobody. Do NOT "fix" this by widening ON_SITE_COMMAND_POSITIONS — that list
// has guard-facing consumers (where-to-report, training loader) and widening
// it would tell a guard to report to a roving SA.
import {
  ON_SITE_COMMAND_POSITIONS,
  positionRank,
  type Position,
} from '@/lib/allowance/types'

/**
 * Positions eligible to be a site's accountable party, for fetch filters:
 * the on-site chain of command plus the Security Assistant fallback.
 * Support roles (Safety Marshal / CCTV) stay excluded — a fixed post is
 * never accountable for a site's paperwork.
 */
export const ACCOUNTABLE_POSITIONS: readonly Position[] = [
  ...ON_SITE_COMMAND_POSITIONS,
  'Security Assistant',
]

const ELIGIBLE: ReadonlySet<string> = new Set(ACCOUNTABLE_POSITIONS)

/** A `detachment_supervisors` row shaped as the accountability surfaces fetch it. */
export interface AssignmentRow {
  detachment_id: string
  position: string
  employees: { full_name: string | null } | null
}

export interface AccountableParty {
  name: string
  position: string
}

/**
 * Resolve ONE accountable party per detachment from `detachment_supervisors`
 * rows: the highest-ranking on-site command row (DC > ADC > Supervisor >
 * Supervisor Reliever), else the assigned Security Assistant, else absent.
 *
 * The command-before-SA precedence falls out of `positionRank` — 'Security
 * Assistant' is last in POSITION_ORDER, below every command position (the
 * position-order test pins this). Rows with support/unknown positions or no
 * employee name are ignored, whatever the caller fetched. Equal-rank ties
 * (two SAs on one site) break alphabetically so the pick is stable across
 * renders regardless of row order.
 */
export function accountablePartyByDetachment(
  rows: AssignmentRow[],
): Map<string, AccountableParty> {
  const best = new Map<string, AccountableParty & { rank: number }>()
  for (const r of rows) {
    const name = r.employees?.full_name
    if (!name || !ELIGIBLE.has(r.position)) continue
    const rank = positionRank(r.position)
    const cur = best.get(r.detachment_id)
    if (!cur || rank < cur.rank || (rank === cur.rank && name.localeCompare(cur.name) < 0)) {
      best.set(r.detachment_id, { name, position: r.position, rank })
    }
  }
  return new Map(
    [...best].map(([detId, { name, position }]) => [detId, { name, position }]),
  )
}
