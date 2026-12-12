// lib/website-leads/aging.ts
// Pure aging helpers for website leads. `nowMs` is injected (computed once
// server-side and passed down) so SSR and hydration render identical text.

const HOUR = 3_600_000
const DAY = 86_400_000

/** Whole days since the lead was received (floored, never negative). */
export function agingDays(createdAtIso: string, nowMs: number): number {
  const ms = Math.max(0, nowMs - new Date(createdAtIso).getTime())
  return Math.floor(ms / DAY)
}

/** Compact age label: "<1h", "5h", "3d". */
export function agingLabel(createdAtIso: string, nowMs: number): string {
  const ms = Math.max(0, nowMs - new Date(createdAtIso).getTime())
  if (ms < HOUR) return '<1h'
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`
  return `${Math.floor(ms / DAY)}d`
}

export type AgingTone = 'fresh' | 'warm' | 'stale' | 'closed'

/** Tone for the aging chip. Closed leads are neutral; open leads escalate at
 *  1 day and 3 days (3d matches the stale-leads dashboard anomaly threshold). */
export function agingTone(createdAtIso: string, nowMs: number, isClosed: boolean): AgingTone {
  if (isClosed) return 'closed'
  const days = agingDays(createdAtIso, nowMs)
  if (days >= 3) return 'stale'
  if (days >= 1) return 'warm'
  return 'fresh'
}
