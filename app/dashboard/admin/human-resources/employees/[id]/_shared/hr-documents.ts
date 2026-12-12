// app/dashboard/admin/human-resources/employees/[id]/_shared/hr-documents.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { isPathUnderScope } from '@/lib/storage/path-scope'
import type { HrAttachmentArea } from '@/lib/employee-profile/hr-attachments'

/**
 * Resolve a stored `hr-documents` path to a 1-hour signed URL.
 *
 * The single minter for this bucket — `discipline-information/actions.ts` used
 * to carry a byte-identical copy, so the same hazard had to be fixed twice.
 *
 * Takes `(area, employeeId, path)` and asserts the path really is under
 * `<area>/<employeeId>/`, which is the convention every writer into this bucket
 * already follows (`buildHrAttachmentPath`, and the two hand-rolled builders in
 * `discipline-information/actions.ts`). Previously the path was an opaque
 * caller-supplied blob and the comment defending that leaned on bucket RLS to
 * "do the scope work" — but that policy is bucket-wide, so it scoped nothing
 * per-employee. `area` is the closed `HrAttachmentArea` union for the reason
 * that union was created: so a caller cannot inject an arbitrary prefix.
 *
 * Gated on the VIEW axis because this is a read; the page itself is already
 * behind `requireAdminSection('human-resources')`, but a server action is its
 * own POST endpoint and does not inherit that.
 */
export async function getHrDocumentSignedUrl(
  area: HrAttachmentArea,
  employeeId: string,
  path: string,
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'human-resources')) return { ok: false, error: 'Forbidden' }

  if (!employeeId) return { ok: false, error: 'No employee.' }
  if (!isPathUnderScope(path, `${area}/${employeeId}`)) {
    return { ok: false, error: 'Invalid file location.' }
  }

  const supabase = await createClient()
  const { data, error } = await supabase.storage.from('hr-documents').createSignedUrl(path, 3600)
  if (error || !data) return { ok: false, error: error?.message ?? 'Failed to sign URL' }
  return { ok: true, url: data.signedUrl }
}
