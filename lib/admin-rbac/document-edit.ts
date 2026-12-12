// lib/admin-rbac/document-edit.ts
// Document records may be edited by an admin who has edit rights on EITHER the
// Deployment section (the page lives there) OR Human Resources (the profile card).
// Pairs the section gate with requireAdmin() per the guard-promotion lesson:
// requireSectionEdit returns {ok:true} for NON-admins by design.

import { requireAdmin, getAuthUser } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'

export type DocEditGate =
  | { ok: true; userId: string }
  | { ok: false; error: string }

export async function requireDocumentEdit(): Promise<DocEditGate> {
  // Throws for non-admins / redirects unauth'd.
  await requireAdmin()
  const [dep, hr] = await Promise.all([
    requireSectionEdit('deployment'),
    requireSectionEdit('human-resources'),
  ])
  if (!dep.ok && !hr.ok) {
    return { ok: false, error: dep.error || 'Read-only access for your classification' }
  }
  // requireAdmin() already established identity via local JWT verification;
  // this is pure id extraction, not a fresh authorization check.
  const user = await getAuthUser()
  if (!user) return { ok: false, error: 'Not signed in' }
  return { ok: true, userId: user.id }
}
