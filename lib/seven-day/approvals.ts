// The "7th-Day Approvals" list: every case waiting for a decision, both clients together, oldest first (issue #393). Pure, so the loader and the
// tests agree. The database reads one client at a time, so a streak that spans both clients comes back once per client with only that client's
// days: both rows are kept, told apart by the client in the key.
import type { SevenDayAdvance, SevenDayClientKind, SevenDayDay, SevenDayGroup } from './types'

export const APPROVAL_CLIENTS: readonly SevenDayClientKind[] = ['mcdonalds', 'planet-sports']

/** What one client's read gave: its groups with a for-approval day, and its for-approval advance requests (the database cuts the list). */
export type ApprovalClientRead = {
  groups: SevenDayGroup[]
  totalGroups: number
  /** The database has more groups than the one call returned. */
  truncated: boolean
  advance: SevenDayAdvance[]
  /** All advance requests for approval, also those the database's cut left out. */
  advanceForApproval: number
}

export type ApprovalRow = {
  key: string
  group: SevenDayGroup
  /** When the longest-waiting reason among the row's for-approval days was FIRST filed; null when none is readable. */
  waitingSince: string | null
}

export type SevenDayApprovalList = {
  rows: ApprovalRow[]
  totalGroups: number
  truncated: boolean
  advance: SevenDayAdvance[]
  advanceForApproval: number
}

/** A day's link as the waiting clock reads it. */
export type ClockLink = {
  id: string | number
  superseded_at: string | null
  superseded_reason: string | null
  decision_id: string | null
  submission: { created_at: string } | null
}

/** When the reason that waits was FIRST filed: a change must not restart the wait. A change supersedes the link `resubmitted` with no decision (a returned reason sent again has one, so its wait
 *  starts anew), and the walk goes back over exactly those. `current` = the current filing's time, the answer without a live link; null when the first filing cannot be read. */
export function firstFiledAt(links: readonly ClockLink[], current: string | null): string | null {
  const sorted = [...links].sort((a, b) => Number(a.id) - Number(b.id))
  let i = sorted.findIndex((l) => l.superseded_at === null)
  if (i < 0) return current
  while (i > 0 && sorted[i - 1].superseded_reason === 'resubmitted' && !sorted[i - 1].decision_id) i--
  return sorted[i].submission?.created_at ?? null
}

/** `firstFiledAt` for a day of a page read, where an unreadable first filing falls back to the current one. */
export function dayFiledAt(day: Pick<SevenDayDay, 'links' | 'current_submission'>): string | null {
  const current = day.current_submission?.created_at ?? null
  return firstFiledAt(day.links, current) ?? current
}

function earliest(values: string[]): string | null {
  return values.reduce<string | null>((best, v) => (best === null || Date.parse(v) < Date.parse(best) ? v : best), null)
}

/** One client's row of one streak. */
export const approvalKey = (g: Pick<SevenDayGroup, 'client_kind' | 'guard_id' | 'streak_start'>) => `${g.client_kind}:${g.guard_id}:${g.streak_start}`

export function mergeApprovals(reads: readonly ApprovalClientRead[]): SevenDayApprovalList {
  // Keyed by client, guard and streak: the row's identity on screen.
  const rows = new Map<string, ApprovalRow & { sortAt: number }>()
  for (const group of reads.flatMap((r) => r.groups)) {
    const waiting = group.days.filter((d) => d.status === 'for_approval')
    const waitingSince = earliest(waiting.flatMap((d) => dayFiledAt(d) ?? []))
    const sortAt = Date.parse(waitingSince ?? earliest(waiting.map((d) => d.work_date)) ?? group.first_work_date)
    const key = approvalKey(group)
    rows.set(key, { key, group, waitingSince, sortAt })
  }
  const advance = reads.flatMap((r) => r.advance).filter((a) => a.status === 'for_approval')

  return {
    rows: [...rows.values()]
      .sort((a, b) => a.sortAt - b.sortAt || a.group.guard_id.localeCompare(b.group.guard_id)
        || a.group.streak_start.localeCompare(b.group.streak_start) || a.group.client_kind.localeCompare(b.group.client_kind))
      .map(({ key, group, waitingSince }) => ({ key, group, waitingSince })),
    totalGroups: reads.reduce((n, r) => n + r.totalGroups, 0),
    truncated: reads.some((r) => r.truncated),
    advance: advance.sort((a, b) => a.expected_date.localeCompare(b.expected_date) || a.id.localeCompare(b.id)),
    advanceForApproval: reads.reduce((n, r) => n + r.advanceForApproval, 0),
  }
}
