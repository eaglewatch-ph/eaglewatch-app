// lib/post-proposals/posts-vs-idof.ts — server-only.
//
// Per-site loader for the "Posts vs IDOF" tab of the IDOF Command Center —
// every active detachment's posts-vs-IDOF status in one pass, so an admin
// can find every mismatched site without opening each detachment page. Uses
// the SAME comparePostsToIdof / hasPermanentAuthorisation / permanentAuthorisation
// helpers loadIdofMatchState (per-detachment) uses, so a site's bucket here
// can never disagree with its own IdofMismatchWidget banner.
import 'server-only'
import { cache } from 'react'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import type { IdofEntry } from '@/types/master-lists'
import {
  comparePostsToIdof,
  hasPermanentAuthorisation,
  permanentAuthorisation,
  type Comparison,
} from './compare'
import { LIVE_POST_COLUMNS, mapLivePostRow } from './read'
import type { LivePost } from './types'

export type SiteRow = {
  id: string
  name: string
  client: string | null
  darEnabled: boolean
  bucket: 'mismatch' | 'matches' | 'not_set_up' | 'no_idof'
  cmp: Comparison
  openProposal: 'draft' | 'submitted' | null
  temporaryPosts: number
  /** Whether a permanent IDOF is in force over the comparison horizon —
   *  computed independently of `bucket` (bucketFor short-circuits to
   *  'not_set_up' before ever computing it) so the tab can tell a
   *  not-set-up site with an IDOF in force apart from one with none. */
  idofInForce: boolean
  /** Post rows exist for this site but none is active (any post_type) —
   *  same semantics as buildIdofMatchState's flag of the same name. A
   *  not_set_up row with this true has posts on file that just can't be
   *  matched against directly (draftToMatchIdof only touches active
   *  permanent posts); it needs the "?match=idof" draft link, not the
   *  generic "Set up posts →". */
  hasInactivePostsOnly: boolean
}

/**
 * Same bucketing logic as loadIdofMatchState's flags, collapsed to one of
 * four mutually-exclusive buckets:
 *   - not_set_up: no active permanent post exists (nothing to compare).
 *   - no_idof: permanent posts exist but no permanent IDOF is in force over
 *     the comparison horizon (hasPermanentAuthorisation === false) — an
 *     expired/not-yet-filed IDOF, judged the same way IdofMismatchWidget does.
 *   - mismatch / matches: cmp.mismatch, once both of the above are ruled out.
 */
export function bucketFor(live: LivePost[], idofs: IdofEntry[], cmp: Comparison, today: string): SiteRow['bucket'] {
  const hasPermanentPosts = live.some((p) => p.is_active && p.post_type === 'permanent')
  if (!hasPermanentPosts) return 'not_set_up'
  const idofInForce = hasPermanentAuthorisation(permanentAuthorisation(idofs, today))
  if (!idofInForce) return 'no_idof'
  return cmp.mismatch ? 'mismatch' : 'matches'
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRow = any

/**
 * Loads every active detachment's posts-vs-IDOF comparison in one pass — four
 * fetchAllRows reads in parallel (detachments, all posts, all IDOF entries,
 * open non-template proposals), grouped by detachment_id in TS. Uses the
 * admin client because the page that calls this is already
 * requireAdminSection('clients')-gated and this needs every site, not just
 * ones the caller's own RLS session can see.
 *
 * fetchAllRows throws on a read error (it never swallows), so a broken read
 * here fails the page render rather than quietly reporting an empty/short
 * site list.
 *
 * Wrapped in React's `cache()` (same precedent as read.ts's
 * loadSitePostsAndIdofs) — the Command Center's "Posts ≠ IDOF" KPI card and
 * the Posts vs IDOF tab both call this with the same `today`, and within a
 * single request that collapses to one scan instead of two.
 */
export const loadPostsVsIdof = cache(async (today: string): Promise<SiteRow[]> => {
  const admin = createAdminClient() as AnyRow
  const started = Date.now()

  const [detachments, postRows, idofRows, proposalRows] = await Promise.all([
    fetchAllRows<{ id: string; name: string; is_dar_enabled: boolean | null; clients: { name: string } | null }>(() =>
      admin
        .from('detachments')
        .select('id, name, is_dar_enabled, clients(name)')
        .in('status', [...DETACHMENT_ACTIVE_STATUSES]),
    ),
    // No detachment_id filter — this reads every site's posts in one shot;
    // comparePostsToIdof does its own is_active/post_type filtering per call.
    fetchAllRows<AnyRow>(() => admin.from('detachment_posts').select(`detachment_id, ${LIVE_POST_COLUMNS}`)),
    fetchAllRows<IdofEntry>(() => admin.from('idof_entries').select('*')),
    // Same "open proposal" filter as getOpenProposal/getOpenProposalId in
    // read.ts: status in (draft, submitted) AND template_name IS NULL — a
    // template can carry a detachment_id (per-detachment templates), so the
    // template_name filter is required or a template would masquerade as an
    // open proposal for its detachment.
    fetchAllRows<{ id: string; detachment_id: string; status: 'draft' | 'submitted' }>(() =>
      admin
        .from('detachment_post_proposals')
        .select('id, detachment_id, status')
        .in('status', ['draft', 'submitted'])
        .is('template_name', null),
    ),
  ])

  const postsByDet = new Map<string, LivePost[]>()
  for (const row of postRows) {
    const detId = row.detachment_id as string
    const list = postsByDet.get(detId) ?? []
    list.push(mapLivePostRow(row))
    postsByDet.set(detId, list)
  }

  const idofsByDet = new Map<string, IdofEntry[]>()
  for (const row of idofRows) {
    const list = idofsByDet.get(row.detachment_id) ?? []
    list.push(row)
    idofsByDet.set(row.detachment_id, list)
  }

  const proposalByDet = new Map<string, 'draft' | 'submitted'>()
  for (const row of proposalRows) proposalByDet.set(row.detachment_id, row.status)

  const rows: SiteRow[] = detachments.map((d) => {
    const live = postsByDet.get(d.id) ?? []
    const idofs = idofsByDet.get(d.id) ?? []
    const cmp = comparePostsToIdof(live, idofs, today)
    const temporaryPosts = live.filter((p) => p.is_active && p.post_type === 'temporary').length
    // Computed independently of bucketFor (which short-circuits before ever
    // deriving idofInForce for a not_set_up site) — see the SiteRow field docs.
    const idofInForce = hasPermanentAuthorisation(permanentAuthorisation(idofs, today))
    const hasInactivePostsOnly = live.length > 0 && !live.some((p) => p.is_active)
    return {
      id: d.id,
      name: d.name,
      client: d.clients?.name ?? null,
      darEnabled: !!d.is_dar_enabled,
      bucket: bucketFor(live, idofs, cmp, today),
      cmp,
      openProposal: proposalByDet.get(d.id) ?? null,
      temporaryPosts,
      idofInForce,
      hasInactivePostsOnly,
    }
  })

  // Kept intentionally (not a debug leftover) — spec §5.2 requires this
  // measured timing line for the PR.
  console.info(`[posts-vs-idof] ${rows.length} sites in ${Date.now() - started}ms`)
  return rows
})
