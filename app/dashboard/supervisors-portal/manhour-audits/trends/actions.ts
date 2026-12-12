// app/dashboard/supervisors-portal/manhour-audits/trends/actions.ts
'use server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { runCrosscheckTrendQuery } from '@/lib/manhour/crosscheck-trend-query'
import { resolveLabels } from '@/app/dashboard/admin/manhour/crosscheck-trends/actions'
import type { TrendFetchArgs, TrendFetchResult } from '@/components/admin/manhour/CrosscheckTrendView'
import { assertSectionView } from '@/lib/admin-rbac/require'

/** Own detachments ∪ active coverage. */
async function coveredDetachmentIds(): Promise<string[]> {
  const access = await requireSupervisorOrAdmin()
  await assertSectionView('reports-supervisor')
  const supabase = await createClient()
  let ids = access.detachmentIds ?? []
  if (!access.isAdmin && access.employeeId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: cov } = await (supabase as any)
      .from('dar_supervisor_coverage')
      .select('detachment_id')
      .eq('covering_employee_id', access.employeeId)
      .is('revoked_at', null)
    const cids: string[] = (cov ?? []).map((r: { detachment_id: string }) => r.detachment_id)
    ids = Array.from(new Set([...ids, ...cids]))
  }
  return ids
}

export async function fetchSupervisorCrosscheckTrend(args: TrendFetchArgs): Promise<TrendFetchResult> {
  const detachmentIds = await coveredDetachmentIds()
  const supabase = await createClient()
  const { numerator, observed } = await runCrosscheckTrendQuery(supabase, {
    from: args.from, to: args.to, violationTypes: args.violationTypes,
    groupBy: args.groupBy, detachmentIds: detachmentIds.length ? detachmentIds : ['00000000-0000-0000-0000-000000000000'],
  })
  const labels = await resolveLabels(supabase, args.groupBy, numerator.map((n) => n.group_key))
  return { numerator, observed, labels }
}

export { coveredDetachmentIds }
