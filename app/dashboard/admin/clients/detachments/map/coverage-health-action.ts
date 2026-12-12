'use server'

import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { refreshCoverageHealthSnapshot, type RefreshResult } from '@/lib/detachments/coverage-health-refresh'

export type RefreshCoverageResult = RefreshResult | { error: string }

// Admin-triggered recompute of the coverage-health snapshot (same batch the cron
// runs). Lets an admin refresh pin colours on demand after a roster change
// instead of waiting for the next hourly run.
export async function refreshCoverageHealthAction(): Promise<RefreshCoverageResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }
  if (!hasAdminClient()) return { error: 'Service-role client not configured.' }
  try {
    return await refreshCoverageHealthSnapshot(createAdminClient())
  } catch (e) {
    return { error: (e as Error)?.message ?? 'Coverage snapshot refresh failed.' }
  }
}
