// Detects "single-post-dominant" clients — clients whose active detachments are
// overwhelmingly Single Post (e.g. Planet Sports, McDonald's, which are large
// fleets of one-guard boutique/store posts). Two surfaces use this:
//
//  - The Add / Edit Detachment form defaults a new site under such a client to
//    "Single Post" (rule E) and warns when one is left "Operational" (rule B) —
//    an Operational store silently drops out of that client's inspection form,
//    which hard-filters to Single Post (the bug that hid Abercrombie / Hollister).
//  - Purely data-driven (no hard-coded client names) so it auto-adapts as the
//    fleet grows.
//
// Pure core (`isSinglePostDominant`) is unit-tested; the DB loader is a thin
// aggregate over active detachments.

import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'

/** A client must have at least this many Single Post sites to qualify. Keeps
 *  tiny clients (1–2 stores) from triggering a default/warning off no signal. */
export const SINGLE_POST_MIN_COUNT = 5

/** Single Post must be at least this fraction of the client's ACTIVE
 *  (operational + single_post) detachments. 0.8 cleanly separates the store
 *  fleets (McDonald's 99%, Planet Sports 100%) from mixed clients
 *  (Megaworld ~36%, Eton ~33%). */
export const SINGLE_POST_DOMINANCE = 0.8

export type ClientStatusCounts = { single_post: number; operational: number }

/** PURE: does this client's active-detachment mix make Single Post the norm? */
export function isSinglePostDominant(counts: ClientStatusCounts): boolean {
  const active = counts.single_post + counts.operational
  if (active === 0) return false
  return (
    counts.single_post >= SINGLE_POST_MIN_COUNT &&
    counts.single_post / active >= SINGLE_POST_DOMINANCE
  )
}

/** PURE: reduce raw {client_id, status} rows to the set of dominant client IDs. */
export function singlePostDominantClientIds(
  rows: { client_id: string | null; status: string }[],
): string[] {
  const byClient = new Map<string, ClientStatusCounts>()
  for (const r of rows) {
    if (!r.client_id) continue
    const c = byClient.get(r.client_id) ?? { single_post: 0, operational: 0 }
    if (r.status === 'single_post') c.single_post += 1
    else if (r.status === 'operational') c.operational += 1
    byClient.set(r.client_id, c)
  }
  const out: string[] = []
  for (const [clientId, counts] of byClient) {
    if (isSinglePostDominant(counts)) out.push(clientId)
  }
  return out
}

/** DB loader: the IDs of every single-post-dominant client. Lightweight —
 *  selects only `client_id, status` over active detachments and aggregates in
 *  JS (no group-by RPC needed; the active set is a few hundred rows). */
export async function loadSinglePostDominantClientIds(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
): Promise<string[]> {
  const { data } = await supabase
    .from('detachments')
    .select('client_id, status')
    .in('status', DETACHMENT_ACTIVE_STATUSES as unknown as string[])
    .not('client_id', 'is', null)
  return singlePostDominantClientIds(
    (data ?? []) as { client_id: string | null; status: string }[],
  )
}
