// lib/guard-requests/vote-shaping.ts
// Pure shaping for the guard-request vote panel. NOT a 'use server' file —
// it must be importable by tests and by the (server-action) vote-queries.
import type { CoguardVote, SupervisorRecommendation } from './types'

/** The minimal admin-access shape the vote gate cares about. Structurally a
 *  subset of AdminAccess (lib/admin-rbac/access.ts) so the full snapshot can
 *  be passed directly. */
export type AdminAccessLike = {
  isAdmin: boolean
  isSuperAdmin: boolean
  isDepartmentManager: boolean
  classifications: readonly unknown[]
}

/** Pure: is this viewer an admin who may see co-guard NAMES + the supervisor
 *  recommendation? getAdminAccess() returns a snapshot for EVERY logged-in
 *  user (null only when unauthenticated), so a bare `!!access` truthiness
 *  check wrongly treats guards/supervisors as admins and leaks names. The
 *  viewer is an admin only with a real admin role/classification: super_admin
 *  / department_manager / legacy 'admin' (invariant #18: every admin carries
 *  it) / any admin classification. Supervisors + guards have none → peer. */
export function isAdminViewer(access: AdminAccessLike | null): boolean {
  return (
    !!access &&
    (access.isAdmin ||
      access.isSuperAdmin ||
      access.isDepartmentManager ||
      access.classifications.length > 0)
  )
}

export type CoguardVoteRow = {
  id: string
  coguard_id: string
  coguard_name: string
  vote: CoguardVote
  voted_at: string | null
  notified_at: string
}

export type VoteCounts = { agree: number; disagree: number; no_response: number; total: number }

export type SupervisorVoteInfo = {
  name: string | null
  stance: SupervisorRecommendation
  reason: string | null
  remarks: string | null
}

export type CoguardVoteDetailsResult = {
  /** true → admin viewer (sees names + supervisor). false → peer (tally only). */
  viewerIsAdmin: boolean
  counts: VoteCounts
  /** employees.id of the viewer iff they are a co-guard for this request (gates inline cast pills). */
  myCoguardId: string | null
  /** the viewer's OWN vote — returned to peers so they can see what they cast without any other names. */
  myVote: { vote: CoguardVote; voted_at: string | null } | null
  /** ADMIN ONLY: the full named co-guard list. Empty array for peers (names never leave the server). */
  votes: CoguardVoteRow[]
  /** ADMIN ONLY: the supervisor's recommendation. null for peers (admin-only decision-support). */
  supervisor: SupervisorVoteInfo | null
}

/** Pure: turn raw (named) vote rows + the supervisor recommendation into a
 *  role-conditional payload. For peers, names + supervisor are dropped HERE
 *  (in the data layer) so a peer's browser never receives them. */
export function shapeVoteDetails(args: {
  rawVotes: CoguardVoteRow[]
  supervisor: SupervisorVoteInfo | null
  isAdmin: boolean
  myCoguardId: string | null
}): CoguardVoteDetailsResult {
  const { rawVotes, supervisor, isAdmin, myCoguardId } = args

  const counts: VoteCounts = { agree: 0, disagree: 0, no_response: 0, total: 0 }
  for (const v of rawVotes) {
    if (v.vote === 'agree' || v.vote === 'disagree' || v.vote === 'no_response') counts[v.vote]++
    counts.total++
  }

  const myRow = myCoguardId ? rawVotes.find((v) => v.coguard_id === myCoguardId) : undefined
  const myVote = myRow ? { vote: myRow.vote, voted_at: myRow.voted_at } : null

  return {
    viewerIsAdmin: isAdmin,
    counts,
    myCoguardId,
    myVote,
    votes: isAdmin ? rawVotes : [],
    supervisor: isAdmin ? supervisor : null,
  }
}
