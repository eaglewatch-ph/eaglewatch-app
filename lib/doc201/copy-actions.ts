// lib/doc201/copy-actions.ts
'use server'

// Server actions of the hard copy / soft copy feature (plan rev 9): record or undo a hard-copy receipt, open an old scan from the
// scan history, purge an old scan. Every export authorizes (lint:authz), rate-limits, and returns { ok, data } | { error }.

import * as Sentry from '@sentry/nextjs'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireDocumentEdit } from '@/lib/admin-rbac/document-edit'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { findEmployeeIdForUserOrThrow, getAuthUser } from '@/lib/auth'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { isEmployeeDocumentPath } from '@/lib/storage/path-scope'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { mayReadScanHistory } from '@/lib/doc201/scan-history-access'
import { supervisorStanding } from '@/lib/doc201/supervisor-standing'
import { runScanPurge } from '@/lib/doc201/scan-purge-server'
import { RESIGNATION_LETTER_DOC_KEY } from '@/lib/employees/documents-pure'
import { revalidateDoc201CopyPages } from '@/lib/doc201/revalidate-pages'
import { recordHardCopyAs } from '@/lib/doc201/record-hard-copy'

const BUCKET = 'employee-documents'
const SIGNED_URL_TTL_SECONDS = 3600

export type RecordHardCopyInput = {
  employeeId: string
  /** Grid key, including 'lesc'. */
  docKey: string
  action: 'received' | 'cleared'
  /** received: the PHT day the paper arrived (not in the future). */
  receivedOn?: string
  note?: string | null
  /**
   * Current lane: the generation the dialog showed (LESC: employees.license_generation). Pending lane: omit and send
   * `forSubmissionId`. Exactly one of the two.
   */
  expectedGeneration?: string
  forSubmissionId?: string
  /** The effective receipt the dialog saw in that lane (null = none). */
  expectedReceiptId: number | null
  /** cleared: the receipt being undone. */
  clearsReceiptId?: number
}

export type RecordHardCopyResult =
  | { ok: true; data: { receiptId: number | null; already?: true } }
  | { error: string; stale?: true; uncertain?: true }

export async function recordHardCopy(input: RecordHardCopyInput): Promise<RecordHardCopyResult> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return { error: gateRes.error }
  const userId = gateRes.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: 'doc201_hard_copy_receipts' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const res = await recordHardCopyAs(userId, input)
  // Once, at the end (h21): every page that reads the projection (lib/doc201/revalidate-pages).
  if ('ok' in res) revalidateDoc201CopyPages(input.employeeId)
  return res
}

/**
 * Open an OLD scan from the scan history (signed URL). The effective gate (R9-10): admin tier with 201 view, an assigned or covering
 * supervisor of the guard's detachment, or the guard (alias-aware). A purged / missing file reads "File no longer available".
 */
export async function getScanHistoryUrl(historyId: number): Promise<{ ok: true; data: { url: string } } | { error: string }> {
  const user = await getAuthUser()
  if (!user) return { error: 'Not signed in' }
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'doc201_scan_history' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  if (!Number.isSafeInteger(historyId) || historyId <= 0) return { error: 'File no longer available' }

  try {
    const admin = createAdminClient() as any
    const { data: row, error } = await admin.from('doc201_scan_history')
      .select('id, employee_id, file_path, purge_state, doc_key, document_type_id').eq('id', historyId).maybeSingle()
    if (error) return { error: 'Could not open the file — try again.' }
    if (!row) return { error: 'File no longer available' }

    const access = await getAdminAccess()
    const adminWith201View = !!access?.isAdmin && (canViewSection(access, 'human-resources') || canViewSection(access, 'deployment'))
    // A resignation letter scan is for admin-tier sessions only (the storage policy says so, but a signed URL is minted by the service role,
    // which bypasses it): no supervisor, covering supervisor or guard reaches an archived letter here.
    if (row.doc_key === RESIGNATION_LETTER_DOC_KEY && !adminWith201View) return { error: "You don't have permission to do that." }
    let assignedSupervisor = false
    let coverage: Array<{ covering_from: string | null; covering_until: string | null; revoked_at: string | null }> = []
    // OrThrow: a failed read lands in the catch below ("try again"), not in "no permission" (#2196).
    const viewerEmployeeId = adminWith201View ? null : await findEmployeeIdForUserOrThrow(admin, user.id)
    if (!adminWith201View && viewerEmployeeId && viewerEmployeeId !== row.employee_id) {
      const { data: guard } = await admin.from('employees').select('detachment_id').eq('id', row.employee_id).maybeSingle()
      if (guard?.detachment_id) ({ assignedSupervisor, coverage } = await supervisorStanding(admin, viewerEmployeeId, guard.detachment_id))
    }
    // An HR-only type (20270306102000) is for HR and the guard: RLS hides its row from a supervisor, but this URL is signed by the service role,
    // so it is asked here too. A separate read so the action works before that file is applied (42703: no column yet, so no HR-only type).
    if (!adminWith201View && viewerEmployeeId !== row.employee_id && row.document_type_id) {
      const { data: type, error: typeError } = await admin.from('document_types').select('hr_only').eq('id', row.document_type_id).maybeSingle()
      if (typeError?.code !== '42703') {
        if (typeError) return { error: 'Could not open the file — try again.' }
        if (type?.hr_only !== false) return { error: "You don't have permission to do that." }
      }
    }
    if (!mayReadScanHistory({
      adminWith201View, viewerEmployeeId, historyEmployeeId: row.employee_id, assignedSupervisor, coverage, today: getRequestTodayPHT(),
    })) return { error: "You don't have permission to do that." }

    if (row.purge_state != null || !row.file_path || !isEmployeeDocumentPath(row.file_path, row.employee_id)) {
      return { error: 'File no longer available' }
    }
    const { data: signed, error: signErr } = await admin.storage.from(BUCKET).createSignedUrl(row.file_path, SIGNED_URL_TTL_SECONDS)
    if (signErr || !signed?.signedUrl) return { error: 'File no longer available' }
    return { ok: true, data: { url: signed.signedUrl } }
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { digest?: unknown }).digest?.toString().startsWith('NEXT_REDIRECT')) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:scan-history-url', level: 'error' })
    return { error: 'Could not open the file — try again.' }
  }
}

/**
 * Purge an old scan (privacy / wrong file). Admin tier with 201 edit rights only. Three steps (R8-3): the begin writer re-checks
 * "no live reference" and marks the row pending, the app deletes the object, the finish writer stamps it purged. A storage failure
 * leaves the row 'pending' (the next purge or the daily sweep completes it).
 */
export async function purgeScanHistory(
  historyId: number,
): Promise<{ ok: true; data: { alreadyPurged?: true } } | { error: string }> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return { error: gateRes.error }
  const userId = gateRes.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: 'doc201_scan_history' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  // Always 'manual', never a client-supplied reason: this is a callable server action, and 'retention' must only be reachable through
  // removePastRetentionScans (which re-checks the past-retention list and the Old Scans view rule).
  return runScanPurge(userId, historyId, 'manual')
}
