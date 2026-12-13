'use server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { fileKindOf } from '@/lib/manhour/documents'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { isDuplicateClientSubmission, isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { UUID_RE } from '@/lib/uuid'

type Result<T = undefined> = { ok: true; data?: T } | { ok: false; error: string }

// A `'use server'` file may only export async actions, so these helpers stay module-private.
const UNCERTAIN = 'Upload failed — check your connection and try again.'

type Recorded = { id: string; detachment_id: string | null; doc_type: string | null; period_label: string | null }
const TYPE_LABEL: Record<string, string> = { dmc: 'DMC', dar: 'DAR', other: 'Other' }

// The record when one exists, null when provably none, 'unknown' when the lookup itself failed.
async function findRecorded(supabase: Awaited<ReturnType<typeof createClient>>, csid: string, userId: string): Promise<Recorded | null | 'unknown'> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).from('manhour_documents').select('id, detachment_id, doc_type, period_label')
    .eq('client_submission_id', csid).eq('uploaded_by', userId).maybeSingle()
  if (error) return 'unknown'
  return (data as Recorded | null) ?? null
}

// A retry keeps the row's id and storage key, but the admin may have edited the detachment / type / period since
// the first attempt. If that first attempt's record DID commit, the found row carries the OLD metadata: a plain
// refusal that says where the file was filed (never a success that is filed somewhere else, never a second insert).
function recordedElsewhere(found: Recorded, input: { detachmentId: string; docType: string; periodLabel: string }): { ok: false; error: string } | null {
  if (found.detachment_id === input.detachmentId && found.doc_type === input.docType && found.period_label === input.periodLabel.trim()) return null
  // Only the detachment differs: the period and type in the old row match this request, so naming them would read
  // as "recorded under the period you chose" and hide the real difference.
  if (found.detachment_id !== input.detachmentId && found.doc_type === input.docType && found.period_label === input.periodLabel.trim()) {
    return { ok: false, error: 'This file was already recorded under a different detachment. Open it in the archive list.' }
  }
  const type = TYPE_LABEL[found.doc_type ?? ''] ?? found.doc_type ?? 'document'
  return { ok: false, error: `This file was already recorded under ${found.period_label ?? 'another period'} — ${type}. Open it in the archive list.` }
}

export async function recordUploadedDocument(input: {
  detachmentId: string; docType: 'dmc' | 'dar' | 'other'; periodLabel: string
  periodStart: string | null; periodEnd: string | null; filePath: string; originalFilename: string; notes: string | null
  /** The dialog's per-file idempotency key (a uuid minted once per row, reused on every retry). */
  clientSubmissionId: string
}): Promise<{ ok: true; data: { id: string } } | { ok: false; error: string; mayExist?: true }> {
  // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
  // axis on top of it. Neither is sufficient alone — requireSectionEdit returns
  // { ok: true } for every non-admin, and requireAdmin() admits an admin whose
  // classification is read-only here. Key is 'manhour' — every caller of this
  // file sits under /dashboard/admin/manhour/archive.
  await requireAdmin()
  const gate1 = await requireSectionEdit('manhour')
  if (!gate1.ok) return { ok: false, error: gate1.error }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'manhour_documents' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  if (!input.detachmentId || !input.periodLabel.trim() || !input.filePath) return { ok: false, error: 'Missing required fields.' }
  if (!UUID_RE.test(input.clientSubmissionId ?? '')) return { ok: false, error: 'Missing upload id — reload the page and try again.' }
  // Idempotent on the dialog's per-file id: a retry after a lost response returns the row that landed.
  const found = await findRecorded(supabase, input.clientSubmissionId, user.id)
  if (found === 'unknown') return { ok: false, error: UNCERTAIN, mayExist: true } // cannot prove absence: never insert blind
  if (found) return recordedElsewhere(found, input) ?? { ok: true, data: { id: found.id } }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error, status } = await (supabase as any).from('manhour_documents').insert({
    detachment_id: input.detachmentId, doc_type: input.docType, period_label: input.periodLabel.trim(),
    period_start: input.periodStart, period_end: input.periodEnd, file_path: input.filePath,
    original_filename: input.originalFilename, file_kind: fileKindOf(input.originalFilename),
    uploaded_by: user.id, notes: input.notes, client_submission_id: input.clientSubmissionId,
  }).select('id').single()
  if (error) {
    if (isDuplicateClientSubmission(error)) {
      const again = await findRecorded(supabase, input.clientSubmissionId, user.id)
      if (again && again !== 'unknown') return recordedElsewhere(again, input) ?? { ok: true, data: { id: again.id } }
      return { ok: false, error: UNCERTAIN, mayExist: true }
    }
    // A lost / timed-out response may follow a COMMITTED insert (same split as lib/supabase/idempotency.ts: isDefiniteRefusal): tell the dialog to keep the object.
    if (!isDefiniteRefusal(error, status)) return { ok: false, error: UNCERTAIN, mayExist: true }
    return { ok: false, error: error.message }
  }
  await logAuditEvent({ action: AUDIT_ACTIONS.manhour.archive_upload, resourceType: 'manhour_documents', resourceId: data.id, metadata: { detachment_id: input.detachmentId, doc_type: input.docType } })
  // no revalidatePath — UploadDialog's onUploaded() runs the safe refresh once per click (one render per click).
  return { ok: true, data: { id: data.id } }
}

export async function voidDocument(id: string): Promise<Result> {
  // See recordUploadedDocument for why this pairing and this section key.
  await requireAdmin()
  const gate1 = await requireSectionEdit('manhour')
  if (!gate1.ok) return { ok: false, error: gate1.error }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { ok: false, error: 'Not authenticated.' }
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'manhour_documents', resourceId: id })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: doc } = await (supabase as any).from('manhour_documents').select('id, voided_at').eq('id', id).maybeSingle()
  if (!doc) return { ok: false, error: 'Document not found.' }
  if (doc.voided_at) return { ok: false, error: 'Document is already voided.' }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('manhour_documents').update({ voided_at: new Date().toISOString() }).eq('id', id)
  if (error) return { ok: false, error: error.message }
  await logAuditEvent({ action: AUDIT_ACTIONS.manhour.archive_void, resourceType: 'manhour_documents', resourceId: id, metadata: {} })
  // no revalidatePath — ArchiveTable.performVoid runs the safe refresh (one render per click).
  return { ok: true }
}

const ARCHIVE_BUCKETS = new Set(['manhour-documents', 'dmc-documents'])

/**
 * Sign the file behind an archive row. Read-only.
 *
 * Takes the archive row's `id` and looks the bucket + path up server-side,
 * rather than accepting them from the caller. `v_manhour_archive` already
 * exposes `id, bucket, file_path`, so this removes the arbitrary-path surface
 * outright instead of merely constraining it — a service-role client signing a
 * caller-supplied key can reach any object in the bucket, and no amount of
 * prefix-checking helps when the row itself is what defines "allowed".
 *
 * The `ARCHIVE_BUCKETS` allowlist stays as belt-and-braces: the view's `bucket`
 * is a literal in the union's SQL today, but the check costs nothing and pins
 * that assumption if the view ever gains a third source.
 *
 * Gated on the VIEW axis, not `requireSectionEdit`: this is a read, and the
 * table stays usable (View / Open in DMC) for read-only manhour admins — the
 * `canEdit` prop threading in `ArchiveTable` already assumes exactly that.
 * A 'dmc-documents' row additionally needs the 'manhour-dmc' view right.
 */
export async function getArchiveSignedUrl(id: string): Promise<Result<{ url: string }>> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'manhour')) return { ok: false, error: 'Forbidden.' }
  if (!id) return { ok: false, error: 'No document.' }

  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row } = await (admin as any)
    .from('v_manhour_archive').select('bucket, file_path').eq('id', id).maybeSingle()
  const doc = row as { bucket: string | null; file_path: string | null } | null
  if (!doc?.bucket || !doc.file_path) return { ok: false, error: 'Document not found.' }
  if (!ARCHIVE_BUCKETS.has(doc.bucket)) return { ok: false, error: 'Unknown bucket.' }
  // A system-generated DMC sheet (or its signed scan) follows the DMC section's own view right, like the page that lists it (#3175). The answer is the
  // missing-row one, so the refusal does not tell a barred admin whether a known id is still a live sheet.
  if (doc.bucket === 'dmc-documents' && !canViewSection(access, 'manhour-dmc')) return { ok: false, error: 'Document not found.' }

  // A spreadsheet is downloaded by navigating the page to its URL: an attachment, so a stored text/plain type cannot render it inline over the archive. A PDF stays inline for the preview.
  const kind = fileKindOf(doc.file_path)
  const { data, error } = await admin.storage.from(doc.bucket).createSignedUrl(doc.file_path, 3600, kind === 'xls' || kind === 'xlsx' ? { download: true } : undefined)
  if (error || !data) return { ok: false, error: error?.message ?? 'Could not sign URL.' }
  return { ok: true, data: { url: data.signedUrl } }
}

export type ResolvedPeriod = { code: string; startDate: string; endDate: string }
export type PeriodResolution = {
  period: ResolvedPeriod | null
  batchNumber: number | null
  hasBatch: boolean
}

/**
 * Resolve the payroll period covering `date` for a detachment's batch. Payroll
 * periods are PER-BATCH, so the detachment's batch is the reference. Returns the
 * batch number even when no date / no covering period, so the caller can show
 * the batch + a link to create the period. hasBatch=false ⇒ detachment isn't
 * assigned to a payroll batch. Read-only.
 */
export async function resolvePeriodForDate(
  detachmentId: string,
  date: string,
): Promise<Result<PeriodResolution>> {
  await requireAdmin()
  const view = await requireSectionView('manhour')
  if (!view.ok) return { ok: false, error: view.error }
  if (!detachmentId) return { ok: true, data: { period: null, batchNumber: null, hasBatch: false } }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const { data: det } = await sb.from('detachments').select('batch_id').eq('id', detachmentId).maybeSingle()
  if (!det?.batch_id) return { ok: true, data: { period: null, batchNumber: null, hasBatch: false } }
  const { data: batch } = await sb.from('payroll_batches').select('batch_number').eq('id', det.batch_id).maybeSingle()
  const batchNumber: number | null = batch?.batch_number ?? null
  if (!date) return { ok: true, data: { period: null, batchNumber, hasBatch: true } }
  const { data: pp } = await sb
    .from('payroll_periods')
    .select('period_code, start_date, end_date')
    .eq('batch_id', det.batch_id)
    .lte('start_date', date)
    .gte('end_date', date)
    .order('start_date', { ascending: false })
    .limit(1)
    .maybeSingle()
  return {
    ok: true,
    data: {
      period: pp ? { code: pp.period_code, startDate: pp.start_date, endDate: pp.end_date } : null,
      batchNumber,
      hasBatch: true,
    },
  }
}
