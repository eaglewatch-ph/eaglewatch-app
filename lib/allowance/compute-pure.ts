// lib/allowance/compute-pure.ts
import type {
  AllowanceRow, ComputedAllowance, DetachmentHeadcount,
  Position, SupervisorAssignment, TierRow,
} from './types'
import { ON_DAR_POSITIONS, SUPPORT_POSITIONS } from './types'
import type { SupportRates } from './support-rates'

export interface ComputeInput {
  self: SupervisorAssignment
  siblings: SupervisorAssignment[]    // includes self; we filter below
  headcount: DetachmentHeadcount
  tiers: TierRow[]                    // tiers for the version active on asOfDate
  stored: AllowanceRow
  /** House rate per support role (app_settings). Used only for SUPPORT_POSITIONS,
   *  which are not tier-paid. A per-detachment `standard_override` still wins. */
  supportRates?: SupportRates
}

/** Returns the highest tier amount where threshold ≤ handled, or null if below floor. */
export function tierLookupPure(handled: number, tiers: TierRow[]): string | null {
  // tiers passed in are already filtered to the active version
  const sorted = [...tiers].sort((a, b) => a.threshold - b.threshold)
  let last: TierRow | null = null
  for (const t of sorted) {
    if (t.threshold <= handled) last = t
    else break
  }
  return last ? String(last.amount) : null
}

export function parseAmount(s: string | null | undefined): number | null {
  if (!s) return null
  const cleaned = s.replace(/[^\d.-]/g, '')
  if (!cleaned || cleaned === '-') return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

export function computeAllowanceRow(input: ComputeInput): ComputedAllowance {
  const { self, siblings, headcount, tiers, stored, supportRates = {} } = input

  // Filter to on-DAR siblings excluding self
  const onDarOthers = siblings.filter(
    (s) => s.employee_id !== self.employee_id && ON_DAR_POSITIONS.has(s.position)
  )

  let handled: number | null = null
  // A support role (Safety Marshal / CCTV) holds a fixed post rather than
  // supervising a headcount, so "guards handled" is meaningless for it — no
  // count, and therefore no tier lookup either. Its allowance is a custom
  // per-detachment figure typed into standard_override below, because the rate
  // is negotiated site by site.
  const isSupport = SUPPORT_POSITIONS.has(self.position)

  if (self.position === 'Security Assistant' || isSupport) {
    handled = null
  } else if (self.position === 'Detachment Commander') {
    // Detachment-wide scope: subtract self + every other on-DAR supervisor
    handled = headcount.ds_count + headcount.ns_count - 1 - onDarOthers.length
  } else {
    // ADC is, by role, the NIGHT-SHIFT supervisor → always NS-scoped, regardless
    // of whether a DS/NS shift was entered on the assignment (the shift field is
    // almost never set, which used to collapse ownShiftCount to 0 → a nonsense
    // negative "handled"). SIC Relievers keep own-shift scope, but their Standard
    // is "Pro-Rated" regardless so their count is only informational.
    const effectiveShift =
      self.position === 'Assistant Detachment Commander' ? 'NS' : self.shift
    const ownShiftCount =
      effectiveShift === 'DS' ? headcount.ds_count
      : effectiveShift === 'NS' ? headcount.ns_count
      : 0
    const sameShift = onDarOthers.filter((s) => s.shift === effectiveShift)
    handled = ownShiftCount - 1 - sameShift.length
  }

  // Apply count_override if set. Skipped for the positions with no headcount
  // basis at all (SA, support roles) — an override there would resurrect a
  // number that then feeds nothing, since neither does a tier lookup.
  if (stored.count_override !== null && self.position !== 'Security Assistant' && !isSupport) {
    handled = stored.count_override
  }

  // Standard
  let standard: string | null
  if (self.position === 'Security Assistant') {
    standard = null
  } else if (isSupport) {
    // Not tier-paid. Start from the house rate in settings (blank if unset);
    // a per-detachment standard_override below still wins, which is what makes
    // the default merely a starting point rather than a policy.
    standard = supportRates[self.position] ?? null
  } else if (self.position === 'Supervisor Reliever') {
    standard = 'Pro-Rated'
  } else if (handled === null) {
    standard = null
  } else {
    standard = tierLookupPure(handled, tiers)
  }

  // Apply standard_override if set
  if (stored.standard_override !== null && stored.standard_override !== undefined && stored.standard_override !== '') {
    standard = stored.standard_override
  }

  // Actuals + excess/lacking.
  // Total = client + agency, treating a blank side as 0 — so an agency-only
  // (or client-only) allowance still produces a figure. Only when BOTH are
  // absent does the total stay null, so policy-only rows (SIC Relievers ->
  // "Pro-Rated") and untouched rows still fall back instead of printing ₱0.00.
  const client = parseAmount(stored.client_subsidized)
  const agency = parseAmount(stored.agency_subsidized)
  const totalActual = client !== null || agency !== null ? (client ?? 0) + (agency ?? 0) : null

  let excess: number | null = null
  if (totalActual !== null) {
    const stdNum = parseAmount(standard)
    if (stdNum !== null) excess = totalActual - stdNum
  }

  return {
    handled,
    standard,
    total_actual: totalActual,
    excess_lacking: excess,
  }
}
