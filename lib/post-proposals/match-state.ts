// lib/post-proposals/match-state.ts — server-only.
//
// Shared "how do this detachment's posts compare to its IDOF" state, reused
// by IdofMismatchWidget (detachment page + IDOF entry page) and — per the
// PR plan — the after-save notice in the Posts editor. Runs the SAME
// comparePostsToIdof used everywhere else in this feature (the approval
// gate, the editor's ?match=idof seed), so this state and a caller's own
// cmp.cells can never disagree with each other.
import 'server-only'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import {
  comparePostsToIdof,
  hasPermanentAuthorisation,
  permanentAuthorisation,
  type Comparison,
} from './compare'
import { loadSitePostsAndIdofs, getOpenProposalId } from './read'
import type { LivePost } from './types'
import type { IdofEntry } from '@/types/master-lists'

export type IdofMatchState = {
  cmp: Comparison
  hasPermanentPosts: boolean
  /** Post rows exist for this site (any post_type) but none is active. A
   *  site with genuinely zero post rows is false here — same "posts exist,
   *  none active" contract IdofMismatchWidget's old is_active-only empty
   *  state collapsed, and the tab's not_set_up bucket did too. */
  hasInactivePostsOnly: boolean
  idofInForce: boolean
  hasIdofRows: boolean
  openProposal: boolean
  /** The rows cmp/hasPermanentPosts/idofInForce were computed from — reuse
   *  these rather than re-reading detachment_posts/idof_entries (e.g. for a
   *  temp-post grid keyed on the same cmp.cells sample dates). */
  live: LivePost[]
  idofs: IdofEntry[]
  today: string
}

/**
 * Pure assembly of an IdofMatchState from already-loaded rows — the single
 * definition of the cmp/hasPermanentPosts/idofInForce/hasIdofRows flags,
 * shared by loadIdofMatchState (which reads the rows itself) and any caller
 * that already has them in hand (e.g. the Posts page, which loaded `live` /
 * `idofs` / whether a proposal is open for its own ProposalEditor and would
 * otherwise re-read the same two tables for IdofMismatchWidget).
 */
export function buildIdofMatchState(
  live: LivePost[],
  idofs: IdofEntry[],
  openProposal: boolean,
  today: string,
): IdofMatchState {
  const cmp = comparePostsToIdof(live, idofs, today)
  // A paused permanent post (empty days_active) counts here on purpose — it
  // never appears in cmp.cells (which is what actually reflects coverage),
  // and draftToMatchIdof deliberately leaves paused posts alone.
  const hasPermanentPosts = live.some(p => p.is_active && p.post_type === 'permanent')
  const hasInactivePostsOnly = live.length > 0 && !live.some(p => p.is_active)
  const idofInForce = hasPermanentAuthorisation(permanentAuthorisation(idofs, today))

  return {
    cmp,
    hasPermanentPosts,
    hasInactivePostsOnly,
    idofInForce,
    hasIdofRows: idofs.length > 0,
    openProposal,
    live,
    idofs,
    today,
  }
}

/**
 * Loads everything needed to render the "posts vs IDOF" mismatch state for
 * one detachment. Reads ALL detachment_posts (not filtered by is_active —
 * comparePostsToIdof / hasPermanentPosts do their own is_active filtering,
 * matching the live-posts contract every other reader in this feature uses)
 * and the full idof_entries ledger, plus a light open-proposal existence
 * check, in parallel.
 *
 * Query errors are surfaced, not swallowed: a failed read must not render as
 * "no posts" / "posts match" — see loadEditorContext's identical reasoning.
 */
export async function loadIdofMatchState(detachmentId: string): Promise<IdofMatchState> {
  const [
    { live, ledger: idofs, postsError, idofError },
    openProposalId,
  ] = await Promise.all([
    loadSitePostsAndIdofs(detachmentId),
    getOpenProposalId(detachmentId),
  ])
  if (postsError) throw new Error(`loadIdofMatchState: could not read posts for ${detachmentId}: ${postsError}`)
  if (idofError) throw new Error(`loadIdofMatchState: could not read IDOF entries for ${detachmentId}: ${idofError}`)

  return buildIdofMatchState(live, idofs, openProposalId !== null, getRequestTodayPHT())
}
