'use server'
// lib/post-proposals/match-summary-action.ts
//
// Gated read action behind IdofSavedNotice (Task 8): after an IDOF
// save/delete/duplicate, wherever the admin lands, the notice asks "do posts
// now match this IDOF?" via this action rather than re-deriving the answer
// client-side — it runs the SAME loadIdofMatchState as IdofMismatchWidget, so
// the two can never disagree.
//
// Gate: requireAdmin() (role/tier) THEN requireSectionView('clients')
// (classification axis — clients is where IDOF entries live). requireAdmin
// alone proves admin-tier but not WHICH admin; requireSectionView alone lets
// every non-admin through (lib/admin-rbac/require.ts). Together they answer
// both "is this an admin" and "does this admin's classification cover
// clients" — the same pairing createIdof/updateIdof/deleteIdof already use.
import { requireAdmin } from '@/lib/auth'
import { requireSectionView } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { loadIdofMatchState } from './match-state'
import { UUID_RE } from '@/lib/uuid'

export type IdofMatchSummary = {
  mismatch: boolean
  DS: string
  NS: string
  hasPosts: boolean
  /** Posts exist for this site but none is active — see
   *  IdofMatchState.hasInactivePostsOnly. IdofSavedNotice shows the mismatch
   *  variant (with the draft-to-match link) for this case even though
   *  hasPosts (active permanent posts) is false, matching
   *  IdofMismatchWidget's own precedence. */
  inactiveOnly: boolean
  idofInForce: boolean
  openProposal: boolean
}

export async function getIdofMatchSummary(
  detachmentId: string,
): Promise<{ ok: true; data: IdofMatchSummary } | { error: string }> {
  await requireAdmin()
  const gate = await requireSectionView('clients')
  if (!gate.ok) return { error: gate.error }
  const userId = gate.access.userId
  const limit = await rateGate('default_server_action', `user:${userId}`, { userId, resourceType: 'idof_match_summary' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  if (!UUID_RE.test(detachmentId)) return { error: 'Invalid detachment' }

  let state: Awaited<ReturnType<typeof loadIdofMatchState>>
  try {
    state = await loadIdofMatchState(detachmentId)
  } catch (err) {
    console.error('[getIdofMatchSummary] failed to load match state', { detachmentId, error: err })
    return { error: 'Could not load the IDOF comparison' }
  }

  return {
    ok: true,
    data: {
      mismatch: state.cmp.mismatch,
      DS: state.cmp.summary.DS,
      NS: state.cmp.summary.NS,
      hasPosts: state.hasPermanentPosts,
      inactiveOnly: state.hasInactivePostsOnly,
      idofInForce: state.idofInForce,
      openProposal: state.openProposal,
    },
  }
}
