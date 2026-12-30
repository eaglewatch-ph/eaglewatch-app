// The "7th-Day Approvals" list: every case waiting for a decision, both clients together, oldest first (issue #393). Pure, so the loader and the
// tests agree. The database reads one client at a time, so a streak that spans both clients comes back once per client with only that client's
// days: both rows are kept, told apart by the client in the key.
import type { SevenDayAdvance, SevenDayClientKind, SevenDayGroup } from './types'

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
  /** When the longest-waiting reason among the row's for-approval days was filed; null when none is readable. */
  waitingSince: string | null
}

export type SevenDayApprovalList = {
  rows: ApprovalRow[]
  totalGroups: number
  truncated: boolean
  advance: SevenDayAdvance[]
  advanceForApproval: number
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
    const waitingSince = earliest(waiting.flatMap((d) => (d.current_submission ? [d.current_submission.created_at] : [])))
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
