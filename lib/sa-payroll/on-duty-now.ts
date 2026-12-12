// lib/sa-payroll/on-duty-now.ts
// "On duty now": an SA who filed Start a while ago and is simply still on shift
// is not a payroll problem. Pure — takes the clock as `nowIso`, so buildDutyLedger
// (which feeds the Submit fingerprint) stays clock-free.
//
// On duty now = the SA's LAST open Start (the engine's structural
// `pairableOpenIdx`: nothing after it, so a later End could still pair) that is
// < 24h old. A stray duplicate Start, a Start older than 24h and an orphan End are
// all still real open duties.

import { DAY24_MS, type LedgerSummary, type OpenDuty } from './duty-ledger'

/** Pure: is this open duty an SA still legitimately on shift at `nowIso`? */
function isOnDutyNow(o: OpenDuty, pairable: boolean, nowMs: number): boolean {
  return pairable && o.kind === 'unpaired_start' && nowMs - Date.parse(o.at) < DAY24_MS
}

/**
 * Splits the engine's open duties into real problems and the on-duty-now Start.
 * Returns a NEW summary: `openDuties` and `totals.openDutyCount` exclude the
 * on-duty Start, which moves to `onDutyNow`. Never fingerprint the result's
 * counts — fingerprint the raw engine output (the fingerprint ignores
 * `onDutyNow` / `pairableOpenIdx` either way).
 */
export function splitOnDutyNow(summary: LedgerSummary, nowIso: string): LedgerSummary {
  const nowMs = Date.parse(nowIso)
  let onDutyNow: OpenDuty | null = null
  const problems: OpenDuty[] = []
  summary.openDuties.forEach((o, i) => {
    if (isOnDutyNow(o, i === summary.pairableOpenIdx, nowMs)) onDutyNow = o
    else problems.push(o)
  })
  return {
    ...summary,
    openDuties: problems,
    pairableOpenIdx: -1,
    onDutyNow,
    totals: { ...summary.totals, openDutyCount: problems.length },
  }
}
