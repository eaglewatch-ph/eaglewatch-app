// lib/awol/dmc-gate.ts
// Pure: decide the DMC hold state from already-fetched periods + DMC rows.
export type PeriodRow = { period_code: string; start_date: string; end_date: string }
export type DmcRow = { period_code: string; signed_at: string | null; voided_at: string | null }
export type DmcGateState = 'eligible' | 'dmc_hold' | 'no_attendance' | 'needs_attention'
export type DmcGateResult = { state: DmcGateState; coveringPeriods: string[]; missingPeriods: string[] }

export function resolveDmcGate(input: {
  lastDuty: string | null
  today: string
  batchId: string | null
  periods: PeriodRow[]   // all payroll_periods for the guard's batch (any that might overlap)
  dmcs: DmcRow[]         // dmc_documents (period_type='payroll') for the guard's detachment
}): DmcGateResult {
  if (!input.lastDuty) return { state: 'no_attendance', coveringPeriods: [], missingPeriods: [] }
  if (!input.batchId) return { state: 'needs_attention', coveringPeriods: [], missingPeriods: [] }

  // Periods overlapping [lastDuty .. today].
  const covering = input.periods.filter(
    (p) => p.end_date >= input.lastDuty! && p.start_date <= input.today,
  )
  if (covering.length === 0) return { state: 'needs_attention', coveringPeriods: [], missingPeriods: [] }

  const signedSet = new Set(
    input.dmcs.filter((d) => d.signed_at && !d.voided_at).map((d) => d.period_code),
  )
  const missing = covering.map((p) => p.period_code).filter((code) => !signedSet.has(code))
  const coveringCodes = covering.map((p) => p.period_code)
  return missing.length === 0
    ? { state: 'eligible', coveringPeriods: coveringCodes, missingPeriods: [] }
    : { state: 'dmc_hold', coveringPeriods: coveringCodes, missingPeriods: missing }
}

export type DmcGatePolicy = 'strict' | 'warn_only'

/** Parse the `awol.dmc_gate_policy` app_settings value.
 *  Anything unrecognized (missing key, garbage) is strict — the safe default. */
export function parseDmcGatePolicy(v: string | null | undefined): DmcGatePolicy {
  return v === 'warn_only' ? 'warn_only' : 'strict'
}

/** Can a case with this hold state be confirmed under this policy?
 *  warn_only relaxes dmc_hold ONLY — no_attendance / needs_attention are data
 *  problems (missing batch_id / no overlapping periods), never policy-waivable. */
export function canConfirmHold(holdState: string, policy: DmcGatePolicy): boolean {
  if (holdState === 'eligible') return true
  if (holdState === 'dmc_hold') return policy === 'warn_only'
  return false
}
