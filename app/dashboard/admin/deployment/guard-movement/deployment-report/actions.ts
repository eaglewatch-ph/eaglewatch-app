'use server'

// Lazy row fetch for drill-down hosts that don't have rows at render time
// (the Queue tab's Deployed chips). The Report page fetches the same rows
// server-side at render instead — both paths share fetchDeploymentRows.

import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { fetchDeploymentRows } from '@/lib/movements/deployment-rows'
import type { DeploymentRow } from '@/lib/movements/deployment-drilldown'

export async function fetchDeploymentGuardRows(opts: {
  from: string
  to: string
  det?: string | null
}): Promise<{ ok: true; rows: DeploymentRow[]; truncated: boolean } | { error: string }> {
  try {
    const access = await getAdminAccess()
    if (!access || !canViewSection(access, 'deployment')) {
      return { error: 'Not authorized.' }
    }
    // Read-only fetch — catch-all tier, same pattern as the cron-health /
    // manhour-archive actions (gate after the RBAC check, keyed per user).
    const limit = await gate('default_server_action', `user:${access.userId}`, {
      userId: access.userId,
      resourceType: 'guard_movement_reports',
    })
    if (!limit.allowed) {
      return { error: rateLimitError(limit, 'default_server_action').message }
    }
    const supabase = await createClient()
    const { rows, truncated } = await fetchDeploymentRows(supabase, opts)
    return { ok: true, rows, truncated }
  } catch (e) {
    console.error('[deployment-report] fetchDeploymentGuardRows failed:', e)
    return { error: 'Failed to load deployment rows. Please try again.' }
  }
}
