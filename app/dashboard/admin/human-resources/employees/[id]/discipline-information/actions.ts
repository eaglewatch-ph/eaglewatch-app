'use server'

import { createClient } from '@/lib/supabase/server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { requireSectionEdit, requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { revalidatePath } from 'next/cache'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'

const ALLOWED_HR_DOC_MIME = new Set([
  'application/pdf', 'image/jpeg', 'image/png', 'image/webp',
])
const MAX_HR_DOC_BYTES = 5 * 1024 * 1024 // 5 MB

const VALID_OUTCOMES = new Set<string>([
  'verbal_warning', 'written_warning', 'suspension', 'demotion', 'termination', 'dismissed_no_action',
])

/**
 * Insert a disciplinary record. The `evidence` field on FormData can be
 * either a File (uploaded to hr-documents and `evidence_url` set to the
 * storage path), an http(s) URL (stored verbatim — viewer renders it as
 * an external link), or absent (no evidence attached).
 *
 * Storage path: hr-documents/discipline/<employee_id>/<record_id>/<filename>.
 * Rollback semantics mirror uploadMemorandum: row is deleted if the
 * upload or evidence_url update fails so no orphan-row-without-file
 * states are visible.
 */
export async function issueDisciplineRecord(
  formData: FormData,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  // SupervisorPortalAccess exposes `userId` (not `{ user }`). Role gate
  // throws on Forbidden so reaching this line means we can write.
  const access = await requireSupervisorOrAdmin()
  // RBAC v2: admin-classification gate for the human-resources section.
  // Supervisors bypass; admins with an HR-write restriction are blocked.
  const gate = await requireSectionEdit('human-resources')
  if (!gate.ok) return gate

  const employeeId = String(formData.get('employee_id') ?? '')
  const outcome = String(formData.get('outcome') ?? '')
  const resolutionDate = String(formData.get('resolution_date') ?? '') || null
  const notes = String(formData.get('notes') ?? '').trim() || null
  const promptedBy = String(formData.get('prompted_by_deviation_action') ?? '') || null
  const evidenceUrlInput = String(formData.get('evidence_url') ?? '').trim()
  const evidenceFile = formData.get('evidence_file')
  const file = evidenceFile instanceof File && evidenceFile.size > 0 ? evidenceFile : null

  if (!employeeId) return { ok: false, error: 'Missing employee_id' }
  if (!VALID_OUTCOMES.has(outcome)) return { ok: false, error: 'Invalid outcome' }
  if (file && evidenceUrlInput) {
    return { ok: false, error: 'Provide either a file or a URL, not both' }
  }

  const supabase = await createClient()

  // 1. Insert the row first so we have an id for the storage path.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: inserted, error: insertErr } = await (supabase as any)
    .from('disciplinary_records')
    .insert({
      employee_id:     employeeId,
      outcome,
      issued_by:       access.userId,
      resolution_date: resolutionDate,
      evidence_url:    evidenceUrlInput || null,
      notes,
      prompted_by_deviation_action: promptedBy,
    })
    .select('id')
    .single()
  if (insertErr) return { ok: false, error: insertErr.message }
  const recordId = String(inserted.id)

  // 2. If a file is attached, upload to hr-documents and update evidence_url.
  if (file) {
    if (!ALLOWED_HR_DOC_MIME.has(file.type)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('disciplinary_records').delete().eq('id', recordId)
      return { ok: false, error: `Unsupported file type ${file.type}` }
    }
    if (file.size > MAX_HR_DOC_BYTES) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('disciplinary_records').delete().eq('id', recordId)
      return { ok: false, error: 'File exceeds 5 MB' }
    }
    const safeName = file.name.replace(/[^\w.\-]/g, '_')
    const path = `discipline/${employeeId}/${recordId}/${safeName}`
    const upRes = await supabase.storage.from('hr-documents').upload(path, file, {
      contentType: file.type,
      upsert: false,
    })
    if (upRes.error) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('disciplinary_records').delete().eq('id', recordId)
      return { ok: false, error: `Upload failed: ${upRes.error.message}` }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updRes = await (supabase as any)
      .from('disciplinary_records')
      .update({ evidence_url: path })
      .eq('id', recordId)
    if (updRes.error) return { ok: false, error: updRes.error.message }
  }

  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true, id: recordId }
}

// ---------- Memorandums ----------

export async function uploadMemorandum(formData: FormData): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  // employee_memorandums INSERT/UPDATE RLS is admin-only (roles && ARRAY['admin']) —
  // unlike disciplinary_records, supervisors are NOT allowed to write this table.
  const gate = await requireAdminSectionEdit('human-resources', 'issue memorandums')
  if (!gate.ok) return gate
  const supabase = await createClient()

  const employeeId = String(formData.get('employee_id') ?? '')
  const memoNumber = String(formData.get('memo_number') ?? '').trim()
  const direction = String(formData.get('direction') ?? '')
  const subject = String(formData.get('subject') ?? '').trim()
  const body = String(formData.get('body') ?? '').trim() || null
  const issuedAt = String(formData.get('issued_at') ?? '')
  const acknowledgedAt = String(formData.get('acknowledged_at') ?? '') || null
  const relatedDisciplineId = String(formData.get('related_discipline_id') ?? '') || null
  const attachment = formData.get('attachment')
  const file = attachment instanceof File ? attachment : null

  if (!employeeId) return { ok: false, error: 'Missing employee_id' }
  if (!memoNumber) return { ok: false, error: 'Memo number is required' }
  if (!subject) return { ok: false, error: 'Subject is required' }
  if (!['sent_to_guard', 'received_from_guard'].includes(direction)) {
    return { ok: false, error: 'Invalid direction' }
  }
  if (!issuedAt) return { ok: false, error: 'Issued date is required' }

  // 1. Insert the row to get the memo id (we need it for the storage path)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const insertRes = await (supabase as any)
    .from('employee_memorandums')
    .insert({
      employee_id:     employeeId,
      memo_number:     memoNumber,
      direction,
      subject,
      body,
      issued_at:       issuedAt,
      issued_by:       gate.access.userId,
      acknowledged_at: acknowledgedAt,
      related_discipline_id: relatedDisciplineId,
    })
    .select('id')
    .single()
  if (insertRes.error) return { ok: false, error: insertRes.error.message }
  const memoId = String(insertRes.data.id)

  // 2. If a file is attached, upload it and update attachment_url
  if (file && file.size > 0) {
    // Pre-upload validation. If we trip these, roll back the row to keep
    // state atomic (no row-without-attachment orphans).
    if (!ALLOWED_HR_DOC_MIME.has(file.type)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('employee_memorandums').delete().eq('id', memoId)
      return { ok: false, error: `Unsupported file type ${file.type}` }
    }
    if (file.size > MAX_HR_DOC_BYTES) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('employee_memorandums').delete().eq('id', memoId)
      return { ok: false, error: `File exceeds 5 MB` }
    }
    const safeName = file.name.replace(/[^\w.\-]/g, '_')
    const path = `memorandums/${employeeId}/${memoId}/${safeName}`
    const upRes = await supabase.storage.from('hr-documents').upload(path, file, {
      contentType: file.type,
      upsert: false,
    })
    if (upRes.error) {
      // Roll back the row so the user can cleanly retry. Best-effort:
      // if the delete also fails, the orphan row stays but the user
      // sees "upload failed" which matches their mental model.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (supabase as any).from('employee_memorandums').delete().eq('id', memoId)
      return { ok: false, error: `Upload failed: ${upRes.error.message}` }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const updRes = await (supabase as any)
      .from('employee_memorandums')
      .update({ attachment_url: path })
      .eq('id', memoId)
    if (updRes.error) return { ok: false, error: updRes.error.message }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.memorandum.upload,
    resourceType: 'employee_memorandums',
    resourceId: memoId,
    metadata: { employee_id: employeeId, direction, memo_number: memoNumber },
  })

  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  return { ok: true, id: memoId }
}

// The signed-URL minter that used to live here was a byte-identical duplicate
// of `_shared/hr-documents.ts:getHrDocumentSignedUrl`. It now lives there only,
// takes `(area, employeeId, path)`, and asserts the path is under that
// employee's folder — see that file for why.
