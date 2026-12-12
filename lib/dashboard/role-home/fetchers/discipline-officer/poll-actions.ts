'use server'

import { createAdminClient } from '@/lib/supabase/admin'
import { requireDisciplineViewer } from '@/lib/admin-rbac/access'
import { countAwaitingIas } from '@/app/dashboard/admin/discipline-cases/queries'
import { getBiometricPendingCount } from './biometric-pending'

/** Runs `fn` behind the discipline-viewer gate, returning null on access denial or error. */
async function gated<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    const res = await requireDisciplineViewer()
    if (!res.ok) return null
    return await fn()
  } catch {
    return null
  }
}

/**
 * Head-count for the "Needs action" card hero:
 * open IAS records (action_taken IS NULL, not voided) + deviation actions awaiting IAS.
 * This must equal the card's needsAction hero on every 60s poll.
 */
// authz-ok: delegates — wrapped by the local gated() helper, which calls requireDisciplineViewer()
// (lib/admin-rbac/access.ts) and returns null on denial before the service-role query runs.
export async function pollDoNeedsActionCount(): Promise<number | null> {
  return gated(async () => {
    const sb = createAdminClient() as any
    const [{ count }, awaiting] = await Promise.all([
      sb
        .from('ias_records')
        .select('id', { count: 'exact', head: true })
        .is('action_taken', null)
        .is('voided_at', null),
      countAwaitingIas(12, sb), // service-role: correct for a pure discipline_officer
    ])
    return (count ?? 0) + awaiting
  })
}

/**
 * Head-count for the "Awaiting IAS" card hero:
 * deviation_actions flagged for discipline with no IAS filed yet (last 12 months).
 */
// authz-ok: delegates — wrapped by the local gated() helper, which calls requireDisciplineViewer()
// (lib/admin-rbac/access.ts) and returns null on denial before the service-role query runs.
export async function pollDoAwaitingIasCount(): Promise<number | null> {
  return gated(() => countAwaitingIas(12, createAdminClient())) // service-role: correct for a pure discipline_officer
}

/**
 * Head-count for the "Biometric violations pending" card hero:
 * biometric_violations rows with status='pending'.
 */
// authz-ok: delegates — wrapped by the local gated() helper, which calls requireDisciplineViewer()
// (lib/admin-rbac/access.ts) and returns null on denial before the service-role query runs.
export async function pollDoBiometricPendingCount(): Promise<number | null> {
  return gated(() => getBiometricPendingCount())
}
