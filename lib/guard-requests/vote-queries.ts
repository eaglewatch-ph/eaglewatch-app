'use server'

// Server actions for the Co-guard voting UI (Phase 4 polish / Track C).
//
// `getVoteDetails` powers the CoguardsModal: it loads every vote row for
// a request joined to the co-guard's full_name, fetches the request's
// supervisor recommendation, resolves whether the *current viewer* is an
// admin and whether they are one of the co-guards, then delegates the
// role-conditional shaping to `shapeVoteDetails` (pure, in vote-shaping.ts).
//
// Role-conditional behaviour (enforced in shapeVoteDetails, not here):
//   - Admin: full named vote list + supervisor recommendation included.
//   - Peer (co-guard / supervisor): tally only, names stripped, supervisor
//     recommendation hidden; own vote is still returned (myVote).
//
// Notes:
//   - We use the embedded select `employees!coguard_id(full_name)` —
//     the FK column is unambiguous on guard_request_coguard_votes but
//     spelling it out keeps the join stable if a second employee FK is
//     ever added to the table.
//   - This file is server-action only ('use server'), so it exports only
//     async actions. The result types live in vote-shaping.ts (non-server
//     file); importers (CoguardsModal) take the action from here and the
//     types directly from vote-shaping.ts. A type re-export from a
//     'use server' file is rejected by Turbopack ("module has no exports").

import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import {
  shapeVoteDetails,
  isAdminViewer,
  type CoguardVoteRow,
  type CoguardVoteDetailsResult,
  type SupervisorVoteInfo,
} from './vote-shaping'

// authz-ok: custom relationship-or-admin gate inline below (isAdminViewer(access)
// OR the filing supervisor OR the subject guard OR a co-guard seeded on the
// request) — not a REAL_GATES-listed helper because the relationship checks
// are request-specific and don't generalize into a reusable named gate.
export async function getVoteDetails(requestId: string): Promise<CoguardVoteDetailsResult> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb: any = supabase

  // Independent reads run in parallel: the caller's identity, the vote rows,
  // the admin snapshot, and the request's supervisor recommendation.
  const [user, votesRes, access, reqRes] = await Promise.all([
    getAuthUser(),  // local JWT verification — read-only modal load
    sb
      .from('guard_request_coguard_votes')
      .select('id, coguard_id, vote, voted_at, notified_at, employees!coguard_id(full_name)')
      .eq('request_id', requestId)
      .order('notified_at', { ascending: true }),
    getAdminAccess(),
    sb
      .from('guard_requests')
      .select('subject_guard_id, supervisor_recommendation, supervisor_reason, supervisor_remarks, filing_supervisor_id')
      .eq('id', requestId)
      .maybeSingle(),
  ])
  // getAdminAccess() returns a snapshot for EVERY logged-in user (null only
  // when unauthenticated), so `!!access` is NOT the admin test — that would
  // leak names to guards/supervisors. isAdminViewer checks for a real admin
  // role/classification (see its doc).
  const isAdmin = isAdminViewer(access)

  const rawVotes: CoguardVoteRow[] = ((votesRes.data ?? []) as Array<{
    id: string
    coguard_id: string
    vote: string
    voted_at: string | null
    notified_at: string
    employees: { full_name: string | null } | null
  }>).map((v) => ({
    id: v.id,
    coguard_id: v.coguard_id,
    coguard_name: v.employees?.full_name ?? '(unnamed)',
    vote: v.vote as CoguardVoteRow['vote'],
    voted_at: v.voted_at,
    notified_at: v.notified_at,
  }))

  // Supervisor recommendation (only needed/returned for admins, but resolving
  // the name is cheap; the shaper drops it for peers).
  let supervisor: SupervisorVoteInfo | null = null
  const reqRow = reqRes.data as
    | {
        subject_guard_id: string | null
        supervisor_recommendation: string | null
        supervisor_reason: string | null
        supervisor_remarks: string | null
        filing_supervisor_id: string | null
      }
    | null

  // Relationship-or-admin gate. Until now this action had NO check that the
  // caller has anything to do with the request — every non-admin got the
  // aggregate agree/disagree tally (via shapeVoteDetails below) for ANY
  // requestId it was handed, regardless of relationship. The `scoped_read`
  // RLS policy on guard_request_coguard_votes doesn't help here: its first
  // OR clause only checks that the request row EXISTS, which is vacuously
  // true for every request. Mirrors cancelRequest's explicit owner-or-admin
  // gate (lib/guard-requests/actions.ts) but widened to every relationship
  // that legitimately sees this data: admin, the filing supervisor, the
  // subject guard, or a co-guard seeded on the request.
  if (!user) throw new Error('Not authenticated')
  let callerEmployeeId: string | null = null
  if (!isAdmin) {
    const { data: emp } = await sb
      .from('employees')
      .select('id')
      .or(`user_id.eq.${user.id},linked_user_ids.cs.{${user.id}}`)
      .maybeSingle()
    callerEmployeeId = emp?.id ?? null
  }
  const isFilingSupervisor = !!reqRow?.filing_supervisor_id && reqRow.filing_supervisor_id === user.id
  const isSubjectGuard = !!callerEmployeeId && callerEmployeeId === reqRow?.subject_guard_id
  const isCoguard = !!callerEmployeeId && rawVotes.some((v) => v.coguard_id === callerEmployeeId)
  if (!isAdmin && !isFilingSupervisor && !isSubjectGuard && !isCoguard) {
    throw new Error('Forbidden: not related to this request')
  }

  if (isAdmin && reqRow?.supervisor_recommendation) {
    let supName: string | null = null
    if (reqRow.filing_supervisor_id) {
      const { data: prof } = await sb
        .from('profiles')
        .select('full_name')
        .eq('id', reqRow.filing_supervisor_id)
        .maybeSingle()
      supName = prof?.full_name ?? null
    }
    supervisor = {
      name: supName,
      stance: reqRow.supervisor_recommendation as SupervisorVoteInfo['stance'],
      reason: reqRow.supervisor_reason,
      remarks: reqRow.supervisor_remarks,
    }
  }

  // Resolve whether the viewer is a co-guard (gates inline casting). Reuses
  // callerEmployeeId resolved above for the relationship gate when available
  // (non-admin); admins re-resolve here since the gate above skips the
  // lookup for them (admins already pass on isAdmin alone). Match by
  // user_id OR linked_user_ids (multi-account support, same pattern as
  // lib/dtr-scope.ts) — without the linked_user_ids branch, a co-guard
  // whose primary auth moved to a linked alt account would see the modal
  // without their inline Agree/Disagree pills.
  let myCoguardId: string | null = null
  if (!isAdmin) {
    if (callerEmployeeId && rawVotes.some((v) => v.coguard_id === callerEmployeeId)) {
      myCoguardId = callerEmployeeId
    }
  } else if (user) {
    const { data: emp } = await sb
      .from('employees')
      .select('id')
      .or(`user_id.eq.${user.id},linked_user_ids.cs.{${user.id}}`)
      .maybeSingle()
    if (emp && rawVotes.some((v) => v.coguard_id === emp.id)) myCoguardId = emp.id
  }

  return shapeVoteDetails({ rawVotes, supervisor, isAdmin, myCoguardId })
}
