'use server'

import { createAdminClient } from '@/lib/supabase/admin'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { todayPHT } from '@/lib/datetime/pht'

export async function snapshotNow(): Promise<
  { ok: true; rowsWritten: number } | { error: string }
> {
  try {
    // requireSupervisorOrAdmin() proves the role — supervisors legitimately
    // call this from the Demand grid, so KEEP it. requireSectionEdit is the
    // classification axis on top: it only narrows admins with a deployment
    // write restriction (lib/admin-rbac/require.ts:33 waves every non-admin
    // through), so it's additive, not a replacement. 'deployment' is the
    // section the calling page (/dashboard/admin/deployment/demand) lives under.
    await requireSupervisorOrAdmin()
    const gate = await requireSectionEdit('deployment')
    if (!gate.ok) return { error: gate.error }
    // Service-role admin client: compute_demand_snapshot does no internal
    // identity check and its `authenticated` EXECUTE grant is revoked, so it
    // can't be triggered directly over REST. The gate above is the authz.
    const { data, error } = await (createAdminClient() as any).rpc('compute_demand_snapshot', {
      p_date: todayPHT(),
    })
    if (error) return { error: error.message }
    // no revalidatePath — SnapshotNowButton router.refresh()es (one render per click).
    return { ok: true, rowsWritten: data ?? 0 }
  } catch (e: any) {
    if (e?.digest?.startsWith?.('NEXT_REDIRECT')) throw e
    return { error: e?.message ?? 'Failed to take snapshot' }
  }
}
