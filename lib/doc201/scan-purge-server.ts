// lib/doc201/scan-purge-server.ts
// The purge sequence of an old scan WITHOUT the per-call rate limit, for callers that already took their limit (the bulk "Remove selected"
// on the Old Scans page checks it ONCE for the whole batch, so a 25-scan batch is never cut off half-way by 25 separate tokens).
// Server-only module on purpose: copy-actions.ts is a 'use server' file where every export is a callable server action, and this function must
// never be one. It keeps the authorization (document-edit gate), the argument validation and the eligibility checks of the begin writer
// ("no live reference"); only the rate limit is the caller's job.

import 'server-only'
import * as Sentry from '@sentry/nextjs'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireDocumentEdit } from '@/lib/admin-rbac/document-edit'
import { logAuditEvent } from '@/lib/audit-log'

const BUCKET = 'employee-documents'
export const PURGE_FAILED = 'Could not remove the file — try again.'

export type PurgeReason = 'manual' | 'employee_deleted' | 'retention'
export type PurgeResult = { ok: true; data: { alreadyPurged?: true } } | { error: string }

/** Validation + the three-step purge (begin -> storage delete -> finish) for an already-authorized, already-rate-limited actor. */
export async function runScanPurge(userId: string, historyId: number, reason: PurgeReason): Promise<PurgeResult> {
  if (!Number.isSafeInteger(historyId) || historyId <= 0) return { error: 'Pick a scan to remove.' }
  if (reason !== 'manual' && reason !== 'employee_deleted' && reason !== 'retention') return { error: 'Unknown reason.' }

  try {
    const admin = createAdminClient() as any
    const begin = await admin.rpc('doc201_scan_history_purge_begin', { p_history_id: historyId, p_actor: userId, p_reason: reason })
    if (begin.error) return { error: PURGE_FAILED }
    const b = (begin.data ?? {}) as { status?: string; file_path?: string; bucket?: string }
    if (b.status === 'already_purged') return { ok: true, data: { alreadyPurged: true } }
    if (b.status === 'live_reference') return { error: 'This scan is the current file of a document — it cannot be removed.' }
    if (b.status === 'not_found') return { error: 'File no longer available' }
    if (b.status !== 'pending' || !b.file_path) return { error: PURGE_FAILED }

    // Step 2: delete the object. Any failure leaves the row 'pending' (retryable); nothing is stamped.
    const { error: rmErr } = await admin.storage.from(b.bucket ?? BUCKET).remove([b.file_path])
    if (rmErr) {
      Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:purge-scan-storage', level: 'error' })
      return { error: PURGE_FAILED }
    }

    const fin = await admin.rpc('doc201_scan_history_purge_finish', { p_history_id: historyId, p_actor: userId })
    const f = (fin.data ?? {}) as { status?: string }
    if (fin.error || (f.status !== 'purged' && f.status !== 'already_purged')) return { error: PURGE_FAILED }

    void logAuditEvent({
      action: 'doc201.scan_history.purge', resourceType: 'doc201_scan_history', resourceId: String(historyId),
      metadata: { reason },
    }).catch(() => {})
    return { ok: true, data: f.status === 'already_purged' ? { alreadyPurged: true } : {} }
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { digest?: unknown }).digest?.toString().startsWith('NEXT_REDIRECT')) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:purge-scan', level: 'error' })
    return { error: PURGE_FAILED }
  }
}

/** The authorized purge without a rate-limit token: re-runs the document-edit gate itself, so it is safe to call from any server path. */
export async function purgeScanHistoryUnthrottled(historyId: number, reason: PurgeReason): Promise<PurgeResult> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return { error: gateRes.error }
  return runScanPurge(gateRes.userId, historyId, reason)
}
