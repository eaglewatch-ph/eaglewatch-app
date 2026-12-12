// lib/guard-requests/decision-support-actions.ts
//
// Thin 'use server' wrappers around the data fetchers in decision-support.ts.
// Lives in a separate file because decision-support.ts intentionally avoids
// the 'use server' directive so its pure projection helpers can be imported
// from anywhere (including unit tests). These wrappers exist so client form
// panels can call the data fetchers via useEffect.
'use server'

import { requireSupervisorOrAdmin, assertDetachmentAccess } from '@/lib/auth'
import {
  getDetachmentSnapshot,
  getGuardDetails,
  getCoincidingRequests,
} from './decision-support'
import type { RequestType } from './types'
import type { DetachmentSnapshot, GuardDetails } from './decision-support-pure'
import { isGuardInScope } from './guard-scope'

/**
 * These wrappers had NO authorization check of any kind — not a role gate, not
 * even `auth.getUser()` — and neither does the reader layer in
 * decision-support.ts, which goes straight to createClient() and queries by the
 * id it is handed. "Thin wrapper" is not a reason to skip the gate: a 'use
 * server' export is a public POST endpoint, so the forms these panels live on
 * being view-gated protects nothing here. Uncalled, that meant any caller could
 * read an arbitrary employee's details or a detachment's pending requests by id.
 *
 * requireSupervisorOrAdmin() matches the surface these panels belong to (the
 * guard-request forms) and the gate its lib/ siblings use — lib/allowance/*
 * use requireAdmin(), supervisors-portal/manhour-audits/trends uses this one.
 * It throws, which is the established behaviour for these fetchers: the client
 * panels call them from a useEffect and already render an error state.
 */
export async function fetchDetachmentSnapshot(detachmentId: string, date: string): Promise<DetachmentSnapshot> {
  const access = await requireSupervisorOrAdmin()
  // Scope (§8): the role gate proves "supervisor or admin", not "supervisor of THIS detachment", and
  // demand_snapshots RLS has no scope condition. A non-admin asking for a detachment outside their accessible
  // set gets the action's existing "nothing" shape. An in-scope SUB whose main is out of scope passes this
  // check and is answered `pooled` by the reader.
  if (!access.isAdmin && !(await assertDetachmentAccess(access, detachmentId))) return { kind: 'unavailable' }
  // null = admin, sees every pool; a supervisor's WHOLE accessible set otherwise, so a sub's request never
  // shows the pool's numbers to someone who cannot see its main.
  return getDetachmentSnapshot(detachmentId, date, access.isAdmin ? null : new Set(access.detachmentIds))
}

export async function fetchGuardDetails(guardId: string, requestType: RequestType): Promise<GuardDetails | null> {
  const access = await requireSupervisorOrAdmin()
  // Scope (same shape as fetchDetachmentSnapshot): the role gate proves "supervisor or admin", not "supervisor of THIS guard".
  // A supervisor passes when the guard's current or home detachment (so a borrowed guard still passes) is in their accessible
  // set, or sits in the same live pool as one that is. Anything else gets the panel's "nothing" shape. null (not a `kind`): this
  // reader returns GuardDetails, and the panel renders null as "No guard details available."
  if (!access.isAdmin && !(await isGuardInScope(guardId, access.detachmentIds))) return null
  return getGuardDetails(guardId, requestType)
}

export async function fetchCoincidingRequests(
  detachmentId: string,
  startDate: string,
  endDate: string,
  excludeGuardId: string,
) {
  const access = await requireSupervisorOrAdmin()
  // Same scope check as fetchDetachmentSnapshot; out of scope -> the empty list this reader already returns.
  if (!access.isAdmin && !(await assertDetachmentAccess(access, detachmentId))) return []
  return getCoincidingRequests(detachmentId, startDate, endDate, excludeGuardId)
}
