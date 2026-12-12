// app/dashboard/admin/deployment/expiring-files/overview/renewal-scan-actions.ts
'use server'

// Opens the scan of ONE renewal from the Renewed guards table (the "Scan" column's View / the preview dialog's Download).
//
// The row only says `scan: 'available'` — it never carries a storage path. Here the provenance is re-resolved on the server from the event
// id (lib/doc201/renewal-scan.ts: current record filed for this expiry -> newest scan-history row for this expiry -> the submission's
// own upload), so a caller cannot ask for any file except the one a renewal row owns, and a replaced scan never changes an older row.
//
// Gate = the Renewed loader's (admin role + deployment section view, rate-limited like loadRenewedPageAction) PLUS the HR / deployment
// document-view check getDocumentSignedUrl applies (lib/employees/documents.ts). Client choice: the SERVICE-ROLE client, used only after
// that gate (as getScanHistoryUrl in lib/doc201/copy-actions.ts does): it has to sign the storage object anyway, and the doc201_scan_history
// RLS admits admin-tier + supervisor sessions, not "anyone who may view the deployment section", so the lookups must not depend on it.
// Every failure maps to a fixed string (h34): never an exception text.

import * as Sentry from '@sentry/nextjs'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { DOC201_RENEWAL_FIELD, DOC201_RENEWAL_READ_KINDS } from '@/lib/doc201/renewal-events'
import { getDoc201EventTypeMap } from '@/lib/doc201/read'
import { RENEWAL_SCAN_GONE, RENEWAL_SCAN_NONE, RENEWAL_SCAN_UNAVAILABLE, resolveRenewalScans } from '@/lib/doc201/renewal-scan'
import { UUID_RE } from '@/lib/doc201/copy-messages'

const BUCKET = 'employee-documents'
const SIGNED_URL_TTL_SECONDS = 3600
const INACTIVE_LIST = `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`

export type RenewalScanUrl = { url: string; mimeType: string | null; fileName: string | null }

export async function getRenewalScanUrl(
  eventId: string,
  /** `download: true` signs the URL with a Content-Disposition: attachment header carrying the file name (the dialog's Download). */
  opts?: { download?: boolean },
): Promise<{ ok: true; data: RenewalScanUrl } | { error: string }> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'deployment')) return { error: 'You do not have access to Deployment records.' }
  // Same document-view check as getDocumentSignedUrl (either section opens employee documents).
  if (!canViewSection(access, 'human-resources') && !canViewSection(access, 'deployment')) {
    return { error: 'You do not have access to employee documents.' }
  }
  const limit = await gate('default_server_action', `user:${access!.userId}`, { userId: access!.userId, resourceType: 'doc201_renewal_scan' })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }
  if (typeof eventId !== 'string' || !UUID_RE.test(eventId)) return { error: RENEWAL_SCAN_NONE }

  try {
    const admin = createAdminClient() as any
    // The event, with the Renewed loader's filters (a renewal kind, an active guard): a row the table would not list opens nothing.
    const { data: ev, error: evErr } = await admin.from('employee_document_events')
      .select('id, employee_id, document_type_id, new_expiry, submission_id, employees!employee_id!inner(status)')
      .eq('id', eventId)
      .in('kind', DOC201_RENEWAL_READ_KINDS)
      .eq(DOC201_RENEWAL_FIELD, true)
      .not('employees.status', 'in', INACTIVE_LIST)
      .maybeSingle()
    if (evErr) return { error: RENEWAL_SCAN_UNAVAILABLE }
    if (!ev) return { error: RENEWAL_SCAN_NONE }

    // A document type outside the 201 map has no scan lookup: never borrow another type's (the key was once defaulted to NBI).
    const docKey = (await getDoc201EventTypeMap(admin)).get(ev.document_type_id)
    if (!docKey) return { error: RENEWAL_SCAN_NONE }
    const found = (await resolveRenewalScans(admin, [{
      id: ev.id, employeeId: ev.employee_id, documentTypeId: ev.document_type_id, docKey,
      newExpiry: ev.new_expiry ?? null, submissionId: ev.submission_id ?? null,
    }])).get(ev.id)
    if (!found || found.state === 'error') return { error: RENEWAL_SCAN_UNAVAILABLE }
    if (found.state === 'none') return { error: RENEWAL_SCAN_NONE }

    const { file } = found
    const { data: signed, error: signErr } = await admin.storage.from(BUCKET).createSignedUrl(
      file.filePath, SIGNED_URL_TTL_SECONDS, opts?.download ? { download: file.fileName ?? true } : undefined,
    )
    if (signErr || !signed?.signedUrl) return { error: RENEWAL_SCAN_GONE }
    return { ok: true, data: { url: signed.signedUrl, mimeType: file.mimeType, fileName: file.fileName } }
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { digest?: unknown }).digest?.toString().startsWith('NEXT_REDIRECT')) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:renewal-scan-url', level: 'error' })
    return { error: RENEWAL_SCAN_UNAVAILABLE }
  }
}
