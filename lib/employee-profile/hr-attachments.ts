//
// Shared helpers for HR-file attachments stored in the private `hr-documents`
// bucket. The pure parts (validate + path) are unit-tested; uploadHrAttachment
// wraps the insert-then-upload contract used by every record tab.

export const ALLOWED_HR_DOC_MIME = new Set<string>([
  'application/pdf', 'image/jpeg', 'image/png', 'image/webp',
])
export const MAX_HR_DOC_BYTES = 5 * 1024 * 1024 // 5 MB

/** The HR-file areas that own a sub-tree of the `hr-documents` bucket. Kept as a
 *  closed union so a future caller can't inject an arbitrary (user-controlled)
 *  path prefix as the storage area. */
export type HrAttachmentArea =
  | 'work-experience'
  | 'appraisals'
  | 'background-investigation'
  | 'uniform-releases'
  // Written by discipline-information/actions.ts rather than uploadHrAttachment
  // below, but they share the bucket and the <area>/<employeeId>/<recordId>/…
  // convention, so the read-side minter needs them in the same closed union.
  | 'discipline'
  | 'memorandums'

export function validateHrAttachment(
  file: { type: string; size: number },
): { ok: true } | { ok: false; error: string } {
  if (!ALLOWED_HR_DOC_MIME.has(file.type)) {
    return { ok: false, error: `Unsupported file type ${file.type}` }
  }
  if (file.size > MAX_HR_DOC_BYTES) {
    return { ok: false, error: 'File exceeds 5 MB' }
  }
  return { ok: true }
}

export function buildHrAttachmentPath(
  area: HrAttachmentArea, employeeId: string, recordId: string, fileName: string,
): string {
  // Sanitize: drop path-illegal chars, then collapse any leading-dot run so an
  // empty or dot-only filename can never produce a malformed storage key.
  const safeName = (fileName || 'file').replace(/[^\w.\-]/g, '_').replace(/^\.+/, '_')
  return `${area}/${employeeId}/${recordId}/${safeName}`
}

/**
 * Validate + upload an attachment to `hr-documents`. Returns the stored path
 * on success. Caller is responsible for writing the path back onto its row
 * (and rolling the row back on failure). `supabase` is a server client.
 */
export async function uploadHrAttachment(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  area: HrAttachmentArea,
  employeeId: string,
  recordId: string,
  file: File,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const valid = validateHrAttachment({ type: file.type, size: file.size })
  if (!valid.ok) return valid
  const path = buildHrAttachmentPath(area, employeeId, recordId, file.name)
  const upRes = await supabase.storage.from('hr-documents').upload(path, file, {
    contentType: file.type,
    upsert: false,
  })
  if (upRes.error) return { ok: false, error: `Upload failed: ${upRes.error.message}` }
  return { ok: true, path }
}
