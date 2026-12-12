// lib/doc201/scan-retention-actions.ts
'use server'

// "Remove selected" for scans past the retention period (owner extra f). Admin tier with 201 edit rights AND Human Resources view (the list's own view rule, canViewOldScans). A bounded batch: every id is
// re-checked against the CURRENT past-retention list (a client can never get an arbitrary scan removed under the retention reason), then each
// row runs the existing purge sequence (begin -> storage delete -> finish) with reason 'retention'. The rate limit is taken ONCE for the whole
// batch (a per-row token would cut a 25-scan batch off half-way); each row still runs the authorization and eligibility checks. One row failing never
// stops the others; the result is per row. Nothing here runs automatically.
import { createAdminClient } from '@/lib/supabase/admin'
import { requireDocumentEdit } from '@/lib/admin-rbac/document-edit'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canViewOldScans } from '@/lib/doc201/old-scans-access'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { purgeScanHistoryUnthrottled } from '@/lib/doc201/scan-purge-server'
import { DOC201_SCAN_RETENTION_YEARS, RETENTION_BATCH_MAX } from '@/lib/doc201/scan-retention'

const NO_ACCESS = 'You do not have permission to remove old scans.'
const NOT_PAST = 'This scan is no longer past the retention period.'

export type RetentionRemoveRow = { id: number; ok: boolean; error?: string }
export type RetentionRemoveResult = { ok: true; data: { rows: RetentionRemoveRow[]; removed: number; failed: number } } | { error: string }

export async function removePastRetentionScans(historyIds: number[]): Promise<RetentionRemoveResult> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return { error: gateRes.error }
  // Same view rule as the Old Scans list (Human Resources view): a Deployment-only editor passes the edit gate but cannot see the list, so they
  // get one constant denial BEFORE input validation, the rate-limit token or any read -- nothing about which ids are on the hidden list leaks.
  if (!canViewOldScans(await getAdminAccess())) return { error: NO_ACCESS }
  if (!Array.isArray(historyIds) || historyIds.length === 0) return { error: 'Pick at least one scan.' }
  const ids = [...new Set(historyIds)]
  if (ids.length > RETENTION_BATCH_MAX) return { error: `Remove at most ${RETENTION_BATCH_MAX} scans at a time.` }
  if (!ids.every((i) => Number.isSafeInteger(i) && i > 0)) return { error: 'Pick a scan to remove.' }

  const limit = await gate('default_server_action', `user:${gateRes.userId}`, { userId: gateRes.userId, resourceType: 'doc201_scan_history' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  try {
    const admin = createAdminClient() as any
    const { data, error } = await admin.rpc('doc201_scan_retention_candidates', {
      p_today: getRequestTodayPHT(), p_years: DOC201_SCAN_RETENTION_YEARS, p_limit: 1000, p_offset: 0,
    })
    if (error) return { error: 'Could not check the retention list — try again.' }
    const eligible = new Set((Array.isArray(data) ? data : []).map((r: { history_id: number | string }) => Number(r.history_id)))

    const rows: RetentionRemoveRow[] = []
    for (const id of ids) {
      if (!eligible.has(id)) { rows.push({ id, ok: false, error: NOT_PAST }); continue }
      const res = await purgeScanHistoryUnthrottled(id, 'retention')
      rows.push('error' in res ? { id, ok: false, error: res.error } : { id, ok: true })
    }
    const removed = rows.filter((r) => r.ok).length
    return { ok: true, data: { rows, removed, failed: rows.length - removed } }
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { digest?: unknown }).digest?.toString().startsWith('NEXT_REDIRECT')) throw err
    return { error: 'Could not remove the scans — try again. Some may already be removed.' }
  }
}
