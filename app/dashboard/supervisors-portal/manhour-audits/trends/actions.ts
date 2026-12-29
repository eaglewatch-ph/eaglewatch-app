// app/dashboard/supervisors-portal/manhour-audits/trends/actions.ts
'use server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { runCrosscheckTrendQuery } from '@/lib/manhour/crosscheck-trend-query'
import { resolveLabels } from '@/app/dashboard/admin/manhour/crosscheck-trends/actions'
import type { TrendFetchArgs, TrendFetchResult } from '@/components/admin/manhour/CrosscheckTrendView'
import { assertSectionView } from '@/lib/admin-rbac/require'
import { resolveRosterScope, type RosterScopeParams } from '@/lib/supervisors-portal/scope'
import { PORTAL_SCOPE_KEYS } from '@/components/nav/portal-nav-config'

/** Own detachments ∪ active coverage. `mustRead` throws on a failed coverage read. */
async function coveredDetachmentIds(mustRead: boolean): Promise<string[]> {
  const access = await requireSupervisorOrAdmin()
  await assertSectionView('reports-supervisor')
  const supabase = await createClient()
  let ids = access.detachmentIds ?? []
  if (!access.isAdmin && access.employeeId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: cov, error } = await (supabase as any)
      .from('dar_supervisor_coverage')
      .select('detachment_id')
      .eq('covering_employee_id', access.employeeId)
      .is('revoked_at', null)
    // With a site picked, a silently dropped coverage list would deny a site the caller does cover.
    if (error && mustRead) throw new Error('Coverage read failed')
    const cids: string[] = (cov ?? []).map((r: { detachment_id: string }) => r.detachment_id)
    ids = Array.from(new Set([...ids, ...cids]))
  }
  return ids
}

/** The covered sites, narrowed by the portal header pick. Nothing picked = all of them. */
export async function resolveTrendScope(params: RosterScopeParams) {
  const access = await requireSupervisorOrAdmin()
  // An admin's client-only or legacy ?view=supervisor pick names no sites, so it counts as nothing picked.
  const picked = PORTAL_SCOPE_KEYS.some((k) => params[k] && !(access.isAdmin && (k === 'client' || (k === 'view' && params[k] === 'supervisor'))))
  const covered = await coveredDetachmentIds(picked)
  if (!picked) return { ok: true as const, scopeIds: covered }
  return resolveRosterScope(params, { ...access, detachmentIds: covered })
}

export async function fetchSupervisorCrosscheckTrend(
  params: RosterScopeParams,
  args: TrendFetchArgs,
): Promise<TrendFetchResult> {
  // Re-resolved here: `params` arrives from the browser, and resolving can only narrow the caller's own sites.
  const scope = await resolveTrendScope(params)
  const detachmentIds = scope.ok ? scope.scopeIds : []
  const supabase = await createClient()
  const { numerator, observed } = await runCrosscheckTrendQuery(supabase, {
    from: args.from, to: args.to, violationTypes: args.violationTypes,
    groupBy: args.groupBy, detachmentIds: detachmentIds.length ? detachmentIds : ['00000000-0000-0000-0000-000000000000'],
  })
  const labels = await resolveLabels(supabase, args.groupBy, numerator.map((n) => n.group_key))
  return { numerator, observed, labels }
}
