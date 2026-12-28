// GET .../employees/[id]/documents/combined-pdf?ids=<record id>,<record id>
// The 201 Files tab's "Download selected as one PDF": the chosen records' scans merged behind a cover page.
import { NextResponse, type NextRequest } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAuthUser, requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { gate } from '@/lib/rate-limit/wrap'
import { tooManyRequests } from '@/lib/rate-limit/response'
import { logAuditEvent } from '@/lib/audit-log'
import { isEmployeeDocumentPath } from '@/lib/storage/path-scope'
import { UUID_RE } from '@/lib/doc201/copy-messages'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { isOldScan } from '@/lib/employees/checklist-201'
import { SECURITY_LICENSE_DOC_KEY } from '@/lib/employees/documents-pure'
import { COMBINED_PDF_MAX_FILES } from '@/lib/employees/document-file'
import { buildCombinedPdf, type CombinedPdfItem, type CombinedPdfSkipped } from '@/lib/employees/combined-pdf'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const BUCKET = 'employee-documents'
// Every chosen scan is held in memory at once, so the total is capped (40 files of 10 MB would be 400 MB).
const MAX_INPUT_BYTES = 100 * 1024 * 1024
const text = (msg: string, status: number) => new NextResponse(msg, { status, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'private, no-store' } })

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  // Before requireAdmin, which would redirect: a fetch follows that to the login page and reads it as the file.
  const user = await getAuthUser()
  if (!user) return text('Not signed in.', 401)
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'human-resources')) return text('You do not have access to employee documents.', 403)
  const limit = await gate('default_server_action', `user:${user.id}`, { userId: user.id, resourceType: 'employee_document_records' })
  if (!limit.allowed) return tooManyRequests(req, limit, 'default_server_action')

  const { id: employeeId } = await ctx.params
  if (!UUID_RE.test(employeeId)) return text('No employee.', 404)
  const ids = [...new Set((req.nextUrl.searchParams.get('ids') ?? '').split(',').map((s) => s.trim()).filter(Boolean))]
  if (ids.length === 0) return text('Choose at least one file.', 400)
  if (ids.length > COMBINED_PDF_MAX_FILES) return text(`Choose at most ${COMBINED_PDF_MAX_FILES} files at a time.`, 400)
  if (!ids.every((i) => UUID_RE.test(i))) return text('Invalid selection.', 400)

  const admin = createAdminClient()
  const { data: rows, error } = await admin.from('employee_document_records')
    .select('id, employee_id, document_type_id, file_path, mime_type, file_size, generation, file_generation, file_license_generation, document_types!document_type_id(key, label, sort_order)')
    .in('id', ids)
  if (error) {
    console.error('[documents] combined-pdf records read failed', { error })
    return text('Could not build the PDF — try again.', 500)
  }
  // Any id that is not this employee's record is refused whole: never a partial pack with a stranger's file in it.
  const records = (rows ?? []) as unknown as Array<{ id: string; employee_id: string; file_path: string | null; mime_type: string | null; file_size: number | null; generation: string | null; file_generation: string | null; file_license_generation: string | null; document_types: { key: string; label: string; sort_order: number } | null }>
  if (records.length !== ids.length || records.some((r) => r.employee_id !== employeeId)) return text('Invalid selection.', 400)

  const { data: emp, error: empError } = await admin.from('employees').select('guard_code, license_generation').eq('id', employeeId).maybeSingle()
  if (empError) {
    console.error('[documents] combined-pdf employee read failed', { error: empError })
    return text('Could not build the PDF — try again.', 500)
  }
  if (!emp) return text('No employee.', 404)

  records.sort((a, b) => (a.document_types?.sort_order ?? 0) - (b.document_types?.sort_order ?? 0) || a.id.localeCompare(b.id))
  const items: CombinedPdfItem[] = []
  const unreadable: CombinedPdfSkipped[] = []
  let inputBytes = 0
  for (const r of records) {
    const label = r.document_types?.label ?? 'Document'
    if (!r.file_path || !isEmployeeDocumentPath(r.file_path, employeeId)) { unreadable.push({ label, reason: 'No file attached' }); continue }
    const overBudget = { label, reason: 'Total size limit reached: download it on its own' }
    // The stored size first (no download), then the real one: older rows have none.
    if (inputBytes + (r.file_size ?? 0) > MAX_INPUT_BYTES) { unreadable.push(overBudget); continue }
    const { data: blob, error: dlError } = await admin.storage.from(BUCKET).download(r.file_path)
    if (dlError || !blob) { unreadable.push({ label, reason: 'File not available' }); continue }
    if (inputBytes + blob.size > MAX_INPUT_BYTES) { unreadable.push(overBudget); continue }
    inputBytes += blob.size
    const old = isOldScan(r, r.document_types?.key === SECURITY_LICENSE_DOC_KEY, (emp as { license_generation: string | null }).license_generation)
    items.push({ label, mimeType: r.mime_type, bytes: new Uint8Array(await blob.arrayBuffer()), ...(old ? { note: 'older scan, the details changed after it was uploaded' } : {}) })
  }

  let built
  try {
    built = await buildCombinedPdf({
      guardCode: (emp as { guard_code: string | null }).guard_code ?? null,
      generatedAtText: formatPhtDateTime(new Date(), 'medium'),
      items,
      unreadable,
    })
  } catch (e) {
    console.error('[documents] combined-pdf build failed', { error: e })
    return text('Could not build the PDF — try again.', 500)
  }

  await logAuditEvent({
    action: 'doc201.combined_pdf_export', resourceType: 'employee_document_records', resourceId: employeeId,
    metadata: { employee_id: employeeId, record_ids: ids, type_keys: records.map((r) => r.document_types?.key ?? null), included: built.included.length, skipped: built.skipped.length },
  }).catch(() => {})

  // Streamed: a buffered function response is capped at about 4.5 MB on Vercel, and a pack of scans is larger.
  return new NextResponse(new Blob([new Uint8Array(built.bytes)]).stream(), {
    status: 200,
    headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="201-files.pdf"', 'Cache-Control': 'private, no-store' },
  })
}
