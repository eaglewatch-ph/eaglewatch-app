'use server'

import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { parseUirStatsParams, previousWindow, toRpcInput } from '@/lib/uir-stats/params'
import { todayPHT } from '@/lib/datetime/pht'
import { resolveUirStatsScope } from '@/lib/uir-stats/scope'
import { fetchUirStatsKeys, fetchUirStatsRowsPage, type UirStatsRow } from '@/lib/uir-stats/query'
import { UIR_COMPARE_KEYS, UIR_RESULT_KEYS, type UirKey } from '@/lib/uir-stats/keys'
import type { UirStatsResult } from '@/lib/uir-stats/types'

export type UirStatsPayload = { current: Partial<UirStatsResult>; previous: Partial<UirStatsResult> | null }

/**
 * Read-only. Role gate + admin view axis; scope is re-resolved server-side.
 *
 * `keys` names the top-level keys this tier needs. It is validated here against the
 * canonical list before it reaches SQL: the RPC raises on an unknown name (by design —
 * a silently ignored typo ships a card that renders empty instead of loading), and this
 * turns that into an error message rather than a 500 from a hand-edited request body.
 *
 * The compare window is fetched only for the keys `previous` is actually read for
 * (design D6), so a tier that reaches none of them costs one call, not two.
 */
export async function getUirStatsAction(search: string, keys: readonly string[]): Promise<{ ok: true; data: UirStatsPayload } | { error: string }> {
  try {
    const access = await requireSaOrAdmin()
    const admin = await getAdminAccess()
    if (admin?.isAdmin && !canViewSection(admin, 'reports-admin')) return { error: 'You do not have access to Admin Reports.' }
    const known = UIR_RESULT_KEYS as readonly string[]
    const unknown = keys.filter((k) => !known.includes(k))
    if (unknown.length) return { error: `Unknown statistics key: ${unknown.join(', ')}` }
    if (keys.length === 0) return { error: 'No statistics keys requested.' }
    const wanted = keys as readonly UirKey[]

    const params = parseUirStatsParams(new URLSearchParams(search), todayPHT())
    const scope = resolveUirStatsScope(access)
    const supabase = await createClient()
    const rpcOpts = { includeReviewers: access.isAdmin }
    const compare = params.cmp ? wanted.filter((k) => (UIR_COMPARE_KEYS as readonly string[]).includes(k)) : []
    const [c, p] = await Promise.all([
      fetchUirStatsKeys(supabase, toRpcInput(params, scope, { ...rpcOpts, keys: wanted })),
      compare.length
        ? fetchUirStatsKeys(supabase, toRpcInput({ ...params, ...previousWindow(params.from, params.to) }, scope, { ...rpcOpts, keys: compare }))
        : Promise.resolve(null),
    ])
    return { ok: true, data: { current: c, previous: p } }
  } catch (e) {
    if (e && typeof e === 'object' && 'digest' in e && String((e as { digest?: string }).digest).startsWith('NEXT_REDIRECT')) throw e
    return { error: e instanceof Error ? e.message : 'Could not load statistics.' }
  }
}

/** Read-only. Same gates as getUirStatsAction; keyset page of the rows behind a view. */
export async function getUirStatsRowsAction(search: string, after: string | null): Promise<{ ok: true; rows: UirStatsRow[]; hasMore: boolean } | { error: string }> {
  try {
    const access = await requireSaOrAdmin()
    const admin = await getAdminAccess()
    if (admin?.isAdmin && !canViewSection(admin, 'reports-admin')) return { error: 'You do not have access to Admin Reports.' }
    const params = parseUirStatsParams(new URLSearchParams(search), todayPHT())
    const scope = resolveUirStatsScope(access)
    const supabase = await createClient()
    // `rpcOpts` here for the same reason the page, getUirStatsAction and the
    // export route pass it — this was the one UIR boundary of four that did not,
    // and `toRpcInput` drops `reviewer` unless `includeReviewers` says otherwise.
    // Effect: an ADMIN drilling in with `?reviewer=<uuid>` active got a rows page
    // that ignored the filter, so the panel listed every reviewer's rows under
    // the count they had just clicked. Not an exposure — a non-admin's reviewer
    // param is gated here exactly as it is on the summary path (that is the
    // whole point of routing the decision through one flag) — but the rows and
    // the number they drill into have to come from the same filter set.
    const rpcOpts = { includeReviewers: access.isAdmin }
    const page = await fetchUirStatsRowsPage(supabase, toRpcInput(params, scope, rpcOpts), after)
    return { ok: true, ...page }
  } catch (e) {
    if (e && typeof e === 'object' && 'digest' in e && String((e as { digest?: string }).digest).startsWith('NEXT_REDIRECT')) throw e
    return { error: e instanceof Error ? e.message : 'Could not load rows.' }
  }
}
