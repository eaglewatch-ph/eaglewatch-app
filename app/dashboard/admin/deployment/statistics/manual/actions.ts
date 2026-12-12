'use server'

// Manual entry for Deployment Statistics (PR3): upserts source='manual' rows
// in deployment_stat_daily for the sheet-only metrics, so the daily Google
// Sheet encoding can stop without losing those series.
//
// Writes go through the SERVICE-ROLE client on purpose: the stats table
// deliberately has no authenticated INSERT/UPDATE/DELETE policy (nightly
// compute + backfills are the only other writers), so the admin gate below is
// the entire authorization story — which is why it is requireAdminSectionEdit,
// not the pass-through requireSectionEdit.

import { revalidatePath } from 'next/cache'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { todayPHT } from '@/lib/datetime/pht'
import { parseManualEntries, type ManualEntryInput } from '@/lib/deployment-stats/manual'

const STATS_PATH = '/dashboard/admin/deployment/statistics'

export async function saveManualStats(input: {
  day: string
  entries: ManualEntryInput[]
}): Promise<{ ok: true; written: number; cleared: number } | { ok: false; error: string }> {
  const gateRes = await requireAdminSectionEdit('deployment', 'record manual statistics')
  if (!gateRes.ok) return { ok: false, error: gateRes.error }
  const rl = await rateGate('default_server_action', `user:${gateRes.access.userId}`, {
    userId: gateRes.access.userId,
    resourceType: 'deployment_stat_daily',
  })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }

  const parsed = parseManualEntries(
    String(input?.day ?? ''),
    Array.isArray(input?.entries) ? input.entries : [],
    todayPHT(),
  )
  if (!parsed.ok) return { ok: false, error: parsed.error }
  if (parsed.upserts.length === 0 && parsed.deletes.length === 0) {
    return { ok: false, error: 'Nothing to save.' }
  }

  const admin = createAdminClient()
  const day = input.day

  if (parsed.upserts.length > 0) {
    const rows = parsed.upserts.map((u) => ({ day, source: 'manual', ...u }))
    const { error } = await (admin as any)
      .from('deployment_stat_daily')
      .upsert(rows, { onConflict: 'day,metric_key,dim,source' })
    if (error) return { ok: false, error: 'Could not save the manual values.' }
  }

  // Cleared inputs delete their manual row (an absent day must read as "no
  // data", never a stored zero the operator didn't intend). Grouped per
  // metric so the delete stays a handful of narrow statements.
  for (const d of parsed.deletes) {
    const { error } = await (admin as any)
      .from('deployment_stat_daily')
      .delete()
      .eq('day', day)
      .eq('source', 'manual')
      .eq('metric_key', d.metric_key)
      .eq('dim', d.dim)
    if (error) return { ok: false, error: 'Could not clear a removed value.' }
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.deployment_stats.manual_save,
    resourceType: 'deployment_stat_daily',
    resourceId: day,
    metadata: {
      written: parsed.upserts.length,
      cleared: parsed.deletes.length,
      metrics: Array.from(new Set([...parsed.upserts, ...parsed.deletes].map((r) => r.metric_key))),
    },
  }).catch(() => {})

  revalidatePath(STATS_PATH)
  revalidatePath(`${STATS_PATH}/manual`)
  return { ok: true, written: parsed.upserts.length, cleared: parsed.deletes.length }
}
