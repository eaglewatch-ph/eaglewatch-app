// app/dashboard/admin/deployment/expiring-files/overview/month-list-actions.ts
'use server'

// "Rebuild the list" for a month whose saved list could not be saved (#2048). The database function (doc201_rebuild_expired_items) refuses unless the
// month is 'unavailable' and the rebuilt list adds up to the saved totals exactly; it never touches the totals. It is service-role only, so the call goes
// through the admin client AFTER the gate: requireAdminSectionEdit('deployment', …) is the required pairing (the calling page lives under Deployment, and
// requireSectionEdit alone passes every non-admin). The actor written to detail_rebuilt_by is the server-side access user id, never a client value.

import { revalidatePath } from 'next/cache'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClient } from '@/lib/supabase/admin'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent } from '@/lib/audit-log'
import { DOC201_MONTH_LIST_FROM } from '@/lib/doc201/expired-history'
import type { MonthListRebuildOutcome, MonthListRebuildResult } from '@/lib/doc201/month-list-rebuild'

const OVERVIEW_PATH = '/dashboard/admin/deployment/expiring-files'
const RESULTS: readonly string[] = ['rebuilt', 'not_unavailable', 'still_mismatch', 'busy']

export async function rebuildMonthList(month: string): Promise<MonthListRebuildOutcome> {
  const auth = await requireAdminSectionEdit('deployment', 'rebuild a month-end list')
  if (!auth.ok) return { ok: false, error: auth.error }

  const limit = await gate('default_server_action', `user:${auth.access.userId}`, {
    userId: auth.access.userId,
    resourceType: 'doc201_expired_history_months',
  })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }

  // A month key only: the value reaches a date parameter, so anything else is a form error, never an RPC call.
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month < DOC201_MONTH_LIST_FROM) {
    return { ok: false, error: 'Unknown month.' }
  }

  const { data, error } = await (createAdminClient() as any).rpc('doc201_rebuild_expired_items', {
    p_month: `${month}-01`,
    p_actor: auth.access.userId,
  })
  if (error || typeof data !== 'string' || !RESULTS.includes(data)) {
    console.error('[doc201] rebuildMonthList', { error })
    return { ok: false, error: 'Could not rebuild the list — try again.' }
  }
  const result = data as MonthListRebuildResult

  if (result === 'rebuilt') {
    void logAuditEvent({
      action: 'doc201.month_list.rebuilt',
      resourceType: 'doc201_expired_history_months',
      resourceId: `${month}-01`,
    }).catch(() => {})
  }
  // Once, at the end (h21): the history card reads the markers on the overview, the scoped detachment page and the list page.
  revalidatePath(OVERVIEW_PATH)
  return { ok: true, result }
}
