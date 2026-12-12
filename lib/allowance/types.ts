// lib/allowance/types.ts

export type Position =
  | 'Detachment Commander'
  | 'Assistant Detachment Commander'
  | 'Supervisor'
  | 'Supervisor Reliever'
  | 'Safety Marshal'
  | 'CCTV'
  | 'Security Assistant'

export type Shift = 'DS' | 'NS' | null

/** Single supervisor assignment, for siblings list */
export interface SupervisorAssignment {
  employee_id: string
  position: Position
  shift: Shift
}

/** Stored row from detachment_supervisor_allowance */
export interface AllowanceRow {
  detachment_id: string
  employee_id: string
  client_subsidized: string | null
  agency_subsidized: string | null
  count_override: number | null
  standard_override: string | null
}

/** A single tier row in the allowance_tiers table */
export interface TierRow {
  version: number
  effective_from: string  // ISO date
  effective_to: string | null
  threshold: number
  amount: number
  per_guard_addl: number
}

/** Output of computeAllowanceRow */
export interface ComputedAllowance {
  handled: number | null      // null = n/a (SA)
  standard: string | null     // numeric string, "Pro-Rated", or null
  total_actual: number | null // sum of parsed client + agency
  excess_lacking: number | null
}

/** Live IDOF headcount snapshot for a detachment as of a date */
export interface DetachmentHeadcount {
  ds_count: number
  ns_count: number
}

/**
 * Positions that take a DAR slot (subtract from siblings counts).
 *
 * Membership here has exactly one effect: a position in this set is
 * subtracted from every OTHER supervisor's Handled count on the same shift
 * (and from a DC's detachment-wide count). It does NOT decide whether the
 * position earns an allowance — that is the branching in `compute-pure.ts`.
 *
 * Every SUPPORT_POSITIONS member is deliberately absent: per agency policy a
 * support role must NOT erode anyone else's Handled count, so assigning one
 * leaves every existing supervisor's allowance untouched.
 */
export const ON_DAR_POSITIONS: ReadonlySet<Position> = new Set([
  'Detachment Commander',
  'Assistant Detachment Commander',
  'Supervisor',
  'Supervisor Reliever',
])

/**
 * Support roles — assigned to a detachment, but NOT part of the chain of
 * command. They hold a fixed post rather than supervising a headcount, which
 * drives three rules, all keyed off this one set:
 *
 * 1. **Not on DAR** (absent from `ON_DAR_POSITIONS`) — they never reduce a
 *    supervisor's Handled count.
 * 2. **No Handled count and no tier lookup** — "guards handled" is meaningless
 *    for a fixed post, so `compute-pure.ts` leaves both null.
 * 3. **Custom allowance per detachment** — the amount is entered by hand into
 *    `standard_override` (the rate differs site to site), not derived from the
 *    tier table.
 *
 * They are also excluded from `ON_SITE_COMMAND_POSITIONS`, so a guard is never
 * told to report to one.
 */
export const SUPPORT_POSITIONS: ReadonlySet<Position> = new Set([
  'Safety Marshal',
  'CCTV',
])

export const POSITION_SHORT: Record<Position, string> = {
  'Detachment Commander': 'DC',
  'Assistant Detachment Commander': 'ADC',
  'Supervisor': 'SPV',
  'Supervisor Reliever': 'SIC Reliever',
  'Safety Marshal': 'SM',
  'CCTV': 'CCTV',
  'Security Assistant': 'SA',
}

/**
 * Canonical top-to-bottom display / sort order for the detachment-role
 * `detachment_supervisors.position` enum. Used to sort both the assignment
 * table and the Allowance table on the detachment profile, the HR
 * Supervisors roster, and the Promotion Order document so every surface
 * reads in the same command hierarchy.
 */
export const POSITION_ORDER: readonly Position[] = [
  // Chain of command…
  'Detachment Commander',
  'Assistant Detachment Commander',
  'Supervisor',
  'Supervisor Reliever',
  // …then support roles (fixed posts, see SUPPORT_POSITIONS)…
  'Safety Marshal',
  'CCTV',
  // …then office-side.
  'Security Assistant',
]

/**
 * Rank a position for sorting. Unknown / null positions sort last (after
 * every known position) so legacy or free-text values fall to the bottom
 * rather than jumping to the top.
 */
export function positionRank(position: string | null | undefined): number {
  const i = POSITION_ORDER.indexOf((position ?? '') as Position)
  return i === -1 ? POSITION_ORDER.length : i
}

/**
 * The on-site chain of command — the positions eligible to be shown to a guard
 * as "who to report to" at their detachment, highest-ranking first.
 *
 * Derived from `POSITION_ORDER` rather than hand-listed so it can never drift
 * out of the canonical hierarchy (two hand-rolled copies of this list had
 * already gone stale by omitting 'Supervisor'). Pair with `positionRank` to
 * pick the highest-ranking row present.
 *
 * Excluded on purpose: every `SUPPORT_POSITIONS` member (a fixed post, not a
 * command role) and 'Security Assistant' (roving/office-side, not on-site).
 */
export const ON_SITE_COMMAND_POSITIONS: readonly Position[] = POSITION_ORDER.filter(
  (p) => !SUPPORT_POSITIONS.has(p) && p !== 'Security Assistant',
)
