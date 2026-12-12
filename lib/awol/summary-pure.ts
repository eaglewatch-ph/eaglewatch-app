export type AwolCaseLite = {
  hold_state: string | null
  confirmed_at: string | null
  current_notice_sequence: number
}

export type AwolSummary = {
  total: number
  awaitingConfirmation: number
  confirmed: number
  bySequence: [number, number, number, number]
  onHold: number
  needsAttention: number
}

/** How many of the given OPEN cases belong to a guard flagged as a repeat
 *  offender. `repeatGuardIds` = the set of employee_ids with >=1 prior real
 *  (closed returned/permanent) AWOL case. Pure — the caller computes the set. */
export function countRepeatOffenders(
  openCases: { employee_id: string }[],
  repeatGuardIds: ReadonlySet<string>,
): number {
  return openCases.filter(c => repeatGuardIds.has(c.employee_id)).length
}

export function summarizeAwolCases(cases: AwolCaseLite[]): AwolSummary {
  const s: AwolSummary = {
    total: cases.length,
    awaitingConfirmation: 0,
    confirmed: 0,
    bySequence: [0, 0, 0, 0],
    onHold: 0,
    needsAttention: 0,
  }
  for (const c of cases) {
    if (c.hold_state === 'needs_attention') { s.needsAttention++; continue }
    if (c.hold_state === 'dmc_hold' || c.hold_state === 'no_attendance') { s.onHold++; continue }
    if (!c.confirmed_at) { s.awaitingConfirmation++; continue }
    const seq = c.current_notice_sequence
    if (seq >= 1 && seq <= 4) { s.bySequence[seq - 1]++; continue }
    s.confirmed++
  }
  return s
}
