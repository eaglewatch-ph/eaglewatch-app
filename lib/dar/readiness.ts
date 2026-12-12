// lib/dar/readiness.ts
//
// "Can this site actually be encoded?" — one pure answer, three consumers
// (the DAR dashboard column + banner, and the detachment page's DAR tab).
//
// The three things people conflate, and why only one of them grants access:
//   - a detachment_supervisors row pointing AT the site is the ONLY thing
//     access.detachmentIds reads (lib/auth.ts, keyed on employee_id), and it
//     is what the dar_entries RLS policies check.
//   - employees.detachment_id says who is physically POSTED there. Never
//     consulted for portal access — a supervisor posted to a site is NOT
//     auto-added to detachment_supervisors.
//   - a resolvable login: employees.user_id, or a non-empty linked_user_ids.
//     No login means the row exists and the person still cannot sign in.
//
// So "assigned" and "can open" are different numbers, and the gap between
// them is the reason enabled sites sat unusable.

import { isPermanentOutStatus } from '@/lib/employee-statuses'

export type ReadinessPerson = {
  status: string | null
  user_id: string | null
  linked_user_ids: string[] | null
}

export type DarReadinessState =
  /** Posts, at least one person who can open it, duty windows set. */
  | 'ready'
  /** Zero active posts — buildRoster returns emptyPool and there is literally nothing to encode. */
  | 'no_posts'
  /** A submitted post proposal is waiting on an admin; outranks no_posts. */
  | 'awaiting_approval'
  /** Nobody assigned (or covering) can sign in — the site is invisible in every portal. */
  | 'no_access'
  /** Encodable, but duty windows are unset so nothing pre-fills. */
  | 'not_ready'

export type DarReadiness = {
  activePosts: number
  /** detachment_supervisors rows, excluding permanent-out people. */
  assigned: number
  /** Of those, how many have a resolvable login. */
  canOpen: number
  /** Active dar_supervisor_coverage grantees with a resolvable login. */
  coverageCanOpen: number
  state: DarReadinessState
  missingDutyWindows: boolean
  /** An open (submitted, non-template) detachment_post_proposals row exists. */
  hasSubmittedProposal: boolean
}

/** A row grants access only if the person is still around AND can sign in.
 *  Mirrors lib/auth.ts's resolution and the dar_entries RLS predicates. */
function canOpenPortal(p: ReadinessPerson): boolean {
  if (isPermanentOutStatus(p.status)) return false
  if (p.user_id) return true
  return Array.isArray(p.linked_user_ids) && p.linked_user_ids.length > 0
}

/**
 * State precedence, highest first:
 *   awaiting_approval > no_posts > no_access > not_ready > ready.
 * A site can be broken in more than one way; `state` is the single worst
 * verdict, and callers that want to show every gap (the dashboard banner)
 * read the raw counts instead.
 *
 * `hasSubmittedProposal` outranks BOTH no_posts and no_access — same reason
 * no_posts already outranked no_access before this state existed: if there
 * is nothing to encode yet, whether anyone can currently sign in is moot.
 * A submitted proposal means a supervisor already engaged with the site and
 * the ball is now in the admin's court, regardless of who can log in today.
 */
export function computeDarReadiness(input: {
  activePosts: number
  supervisors: ReadinessPerson[]
  coverers: ReadinessPerson[]
  hasDutyWindows: boolean
  hasSubmittedProposal?: boolean
}): DarReadiness {
  const live = input.supervisors.filter((s) => !isPermanentOutStatus(s.status))
  const assigned = live.length
  const canOpen = live.filter(canOpenPortal).length
  const coverageCanOpen = input.coverers.filter(canOpenPortal).length
  const missingDutyWindows = !input.hasDutyWindows
  const hasSubmittedProposal = !!input.hasSubmittedProposal

  // `awaiting_approval` takes the slot `no_posts` held, which transitively puts it above
  // `no_access` too — that is forced by the existing `no_posts > no_access` ordering above, not a
  // new judgement. Be aware of what it costs: as of 2026-09-15 three of the four DAR-enabled
  // sites with zero posts (Abiva, Hiyas, Ayala East Gallery) ALSO have nobody who can sign in, so
  // a pending proposal moves them out of the dashboard's blocked list and into "waiting on your
  // approval" while that second, un-fixed problem is still true. DarReadinessBanner therefore
  // annotates such a row explicitly — approving posts for a site with no login does not make it
  // usable, and the queue must not imply otherwise.
  const state: DarReadinessState =
    hasSubmittedProposal ? 'awaiting_approval'
    : input.activePosts === 0 ? 'no_posts'
    : canOpen + coverageCanOpen === 0 ? 'no_access'
    : missingDutyWindows ? 'not_ready'
    : 'ready'

  return {
    activePosts: input.activePosts,
    assigned,
    canOpen,
    coverageCanOpen,
    state,
    missingDutyWindows,
    hasSubmittedProposal,
  }
}

/** Short chip label for the dashboard column. */
export function readinessLabel(r: DarReadiness): string {
  switch (r.state) {
    case 'no_posts':          return 'No posts'
    case 'awaiting_approval': return 'Pending approval'
    case 'no_access':         return 'Nobody can open'
    case 'not_ready':         return 'No duty times'
    case 'ready':              return 'Ready'
  }
}
