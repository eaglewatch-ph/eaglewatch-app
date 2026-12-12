'use server'

import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'

/**
 * Head-count behind the Discipline Cases tap-to-refresh banner.
 *
 * This used to be three head-counts issued from the BROWSER Supabase client
 * inside DisciplineNewItemsBanner, where the page's
 * requireAdminSection('discipline') gate constrained it not at all — a
 * `layout.tsx` gate covers the page render and nothing else, and no
 * action-level fix can reach a query the browser makes directly. Moving the
 * poll server-side puts it behind the same axis as the page and its sibling
 * action `exportDisciplineRows`, and stops three table names + their
 * predicates shipping to every client.
 *
 * Shape matches lib/dashboard/role-home/fetchers/discipline-officer/
 * poll-actions.ts (the DO card pills, already server actions on this same
 * hook): `number | null`, null on denial or error, which useNewRowsSignal
 * already folds as a failed read rather than as "nothing new".
 *
 * Gate is the non-redirecting read of the page's own key — getAdminAccess() +
 * canViewSection(access, 'discipline'), the read-only branch of the CLAUDE.md
 * action-authz rule. requireAdminSection('discipline') is the page gate but it
 * redirect()s, which on a 60s poll would reject the promise every tick instead
 * of returning a value the hook can fold.
 *
 * Uses the caller's own cookie-scoped client, NOT createAdminClient(): the
 * banner's count must agree with the baseline the page rendered from, and
 * page.tsx reads all three sources through `createClient()`. A service-role
 * count that saw rows the page's RLS-filtered query did not would show a
 * permanent phantom "N new" pill. (The DO pills use the admin client for the
 * opposite reason — their viewer can be a pure discipline_officer with no
 * admin role, who does not pass ias_records RLS. This page is admin-only.)
 *
 * `cutoffIso` / `cutoffDate` are window bounds, not scope: the gate above is
 * unconditional, so a caller cannot widen what they may read by changing them.
 */
export async function pollDisciplineNewItemsCount(
  cutoffIso: string,
  cutoffDate: string,
): Promise<number | null> {
  try {
    const access = await getAdminAccess()
    if (!canViewSection(access, 'discipline')) return null

    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = supabase as any

    // Predicates mirror the page's current-window queries — unchanged from the
    // browser-side version they replace.
    const [ias, flagged, rbtd] = await Promise.all([
      sb
        .from('ias_records')
        .select('id', { count: 'exact', head: true })
        .is('parent_movement_id', null)
        .gte('filed_at', cutoffIso),
      sb
        .from('deviation_actions')
        .select('id', { count: 'exact', head: true })
        .eq('action_type', 'for_discipline')
        .is('ias_record_id', null)
        .gte('submitted_at', cutoffIso),
      sb
        .from('guard_movement_reports')
        .select('id', { count: 'exact', head: true })
        .eq('movement_type', 'request_back_to_duty')
        .eq('rbtd_is_discipline_case', true)
        .gte('effective_date', cutoffDate),
    ])

    // supabase-js resolves with `{ error }` rather than throwing, so a failed
    // source has to be folded explicitly or the pill reports a confident
    // undercount (the EWIAPP-D asymmetry useNewRowsSignal documents).
    if (ias.error || flagged.error || rbtd.error) return null
    return (ias.count ?? 0) + (flagged.count ?? 0) + (rbtd.count ?? 0)
  } catch {
    return null
  }
}
