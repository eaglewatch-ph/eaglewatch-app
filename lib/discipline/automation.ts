// Pure decision logic for the discipline auto-nudge cron. Caller passes PHT date
// strings + per-case history flags; no timezone work here (deterministic + tested).

/** Whole days between two YYYY-MM-DD strings, anchored to UTC-midnight so the
 *  result is a stable integer regardless of the runtime zone. 0 on bad input. */
export function daysSince(dateStr: string, today: string): number {
  const from = Date.parse(`${dateStr}T00:00:00Z`)
  const to = Date.parse(`${today}T00:00:00Z`)
  if (Number.isNaN(from) || Number.isNaN(to)) return 0
  return Math.round((to - from) / 86_400_000)
}

/** Auto-nudge once when the case is old enough and has no prior auto_nudge row.
 *  (Caller pre-filters to stalled cases, so stalled-ness is implied here.) */
export function shouldAutoNudge(opts: {
  filedDaysAgo: number
  autonudgeDays: number
  hasAutoNudgeRow: boolean
}): boolean {
  return opts.filedDaysAgo >= opts.autonudgeDays && !opts.hasAutoNudgeRow
}

/** Escalate once when the auto-nudge is old enough, the case is still stalled,
 *  and it has not been escalated yet. */
export function shouldEscalate(opts: {
  autoNudgedDaysAgo: number
  escalationDays: number
  hasEscalationRow: boolean
  stillStalled: boolean
}): boolean {
  return (
    opts.stillStalled &&
    opts.autoNudgedDaysAgo >= opts.escalationDays &&
    !opts.hasEscalationRow
  )
}
