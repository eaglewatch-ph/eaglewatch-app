'use server'
import { createClient } from '@/lib/supabase/server'
import { requireSaSupervisorOrAdmin } from '@/lib/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { passesSectionView } from '@/lib/admin-rbac/require'
import { parseCiStatsParams, previousWindow, toRpcInput, toNowRpcInput, resolveOwnerMe } from '@/lib/ci-stats/params'
import { todayPHT } from '@/lib/datetime/pht'
import { fetchCiStatsKeys, fetchCiStatsNow, fetchCiStatsRowsPage } from '@/lib/ci-stats/query'
import { CI_COMPARE_KEYS, CI_RESULT_KEYS, type CiKey } from '@/lib/ci-stats/keys'
import { buildCiRpcCtx } from '@/lib/ci-stats/rpc-ctx'
import {
  projectCiStatsForViewer, projectCiStatsForViewerOrNull, projectCiStatsRowsForViewer, projectCiStatsNowForViewer,
  type CiStatsForViewer, type CiStatsRowForViewer, type CiStatsNowForViewer,
} from '@/lib/ci-stats/viewer-projection'

/**
 * What the client receives. Both halves are `CiStatsForViewer`, which only
 * lib/ci-stats/viewer-projection.ts can produce — so returning the RPC's answer
 * unprojected (which is what this action did until 2026-09-14: it read
 * `isAdmin` off its view gate and then never used it) does not compile.
 */
export type CiStatsPayload = { current: CiStatsForViewer; previous: CiStatsForViewer | null }
type Gate = { ok: true; isAdmin: boolean; userId: string } | { error: string }

/** Read-only view axis: role gate (SA, supervisor, or admin — a supervisor now
 *  reads their own detachments' incidents, RLS-scoped, see D16 in the AMENDMENTS
 *  file) + admin classification on reports-sa (an admin who also holds the sa role passes,
 *  owner decision 2026-10-07 — see passesSectionView). No requireSectionEdit — nothing
 *  is written. Carries `userId` (D18b) so callers can resolve `owner=me` —
 *  `requireSaSupervisorOrAdmin()` already has it; this just doesn't drop it. */
async function viewGate(): Promise<Gate> {
  const access = await requireSaSupervisorOrAdmin()
  const admin = await getAdminAccess()
  if (admin && !passesSectionView(admin, 'reports-sa')) return { error: 'You do not have access to Security Assistant Reports.' }
  return { ok: true, isAdmin: access.isAdmin, userId: access.userId }
}
const rethrowRedirect = (e: unknown) => { if (e && typeof e === 'object' && 'digest' in e && String((e as { digest?: string }).digest).startsWith('NEXT_REDIRECT')) throw e }

/**
 * `keys` names the top-level keys this tier needs. It is validated here against the
 * canonical list before it reaches SQL: the RPC raises on an unknown name by design -- a
 * silently ignored typo ships a card that renders empty instead of loading -- and this
 * turns that into a message rather than a 500 from a hand-edited request body.
 *
 * The compare window is fetched only for the keys `previous` is actually read for (design
 * D6), so a tier that reaches none of them costs one call, not two. This page's
 * mcdo-monthly preset sets cmp=true, so it pays that on a default path.
 */
// authz-ok: read-only; viewGate() = requireSaSupervisorOrAdmin + passesSectionView('reports-sa'), RLS scopes rows
export async function getCiStatsAction(search: string, keys: readonly string[]): Promise<{ ok: true; data: CiStatsPayload } | { error: string }> {
  try {
    const g = await viewGate(); if ('error' in g) return g
    const known = CI_RESULT_KEYS as readonly string[]
    const unknown = keys.filter((k) => !known.includes(k))
    if (unknown.length) return { error: `Unknown statistics key: ${unknown.join(', ')}` }
    if (keys.length === 0) return { error: 'No statistics keys requested.' }
    const wanted = keys as readonly CiKey[]
    const params = resolveOwnerMe(parseCiStatsParams(new URLSearchParams(search), todayPHT()), g.userId)
    const supabase = await createClient(); const c = await buildCiRpcCtx(supabase)
    const compare = params.cmp ? wanted.filter((k) => (CI_COMPARE_KEYS as readonly string[]).includes(k)) : []
    const [current, previous] = await Promise.all([
      fetchCiStatsKeys(supabase, toRpcInput(params, c, { keys: wanted })),
      compare.length
        ? fetchCiStatsKeys(supabase, toRpcInput({ ...params, ...previousWindow(params.from, params.to) }, c, { keys: compare }))
        : Promise.resolve(null),
    ])
    // Delivery data is admin-only (D3/D17b). This is the tier boundary: every
    // key the client will ever hold comes through here, so the projection goes
    // here rather than in each card — 'delivery' is in CI_ABOVE_FOLD_KEYS via
    // CI_INSIGHT_KEYS, so it is requested on an ordinary page load for every role.
    return { ok: true, data: { current: projectCiStatsForViewer(current, g.isAdmin), previous: projectCiStatsForViewerOrNull(previous, g.isAdmin) } }
  } catch (e) { rethrowRedirect(e); return { error: e instanceof Error ? e.message : 'Could not load statistics.' } }
}
// authz-ok: read-only; viewGate() = requireSaSupervisorOrAdmin + passesSectionView('reports-sa'), RLS scopes rows
export async function getCiStatsNowAction(search: string): Promise<{ ok: true; data: CiStatsNowForViewer } | { error: string }> {
  try {
    const g = await viewGate(); if ('error' in g) return g
    const params = resolveOwnerMe(parseCiStatsParams(new URLSearchParams(search), todayPHT()), g.userId)
    const supabase = await createClient(); const c = await buildCiRpcCtx(supabase)
    // The board is the third server->client boundary on this page and now carries
    // the same brand as the other two. The projection is an IDENTITY today —
    // ci_stats_now holds no delivery data — so this line changes no byte of the
    // response; what it changes is that the boundary has a mechanism, and that
    // the guard can count `fetchCiStatsNow` like any other fetch helper rather
    // than exempting it by configuration. See lib/ci-stats/viewer-projection.ts.
    return { ok: true, data: projectCiStatsNowForViewer(await fetchCiStatsNow(supabase, toNowRpcInput(params, c)), g.isAdmin) }
  } catch (e) { rethrowRedirect(e); return { error: e instanceof Error ? e.message : 'Could not load the board.' } }
}
// authz-ok: read-only; viewGate() = requireSaSupervisorOrAdmin + passesSectionView('reports-sa'), RLS scopes rows
export async function getCiStatsRowsAction(search: string, after: string | null): Promise<{ ok: true; rows: CiStatsRowForViewer[]; hasMore: boolean } | { error: string }> {
  try {
    const g = await viewGate(); if ('error' in g) return g
    const params = resolveOwnerMe(parseCiStatsParams(new URLSearchParams(search), todayPHT()), g.userId)
    const supabase = await createClient(); const c = await buildCiRpcCtx(supabase)
    // Same rule one shape down: the row's `delivery_status` / `resent` columns
    // are the per-incident form of the redacted summary fields.
    const page = await fetchCiStatsRowsPage(supabase, toRpcInput(params, c), after)
    return { ok: true, rows: projectCiStatsRowsForViewer(page.rows, g.isAdmin), hasMore: page.hasMore }
  } catch (e) { rethrowRedirect(e); return { error: e instanceof Error ? e.message : 'Could not load rows.' } }
}
