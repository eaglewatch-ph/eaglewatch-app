'use server'

import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent } from '@/lib/audit-log'
import type { ShareKind } from './config'

type Result = { ok: true; data: { revoked: number } } | { ok: false; error: string }

/** Per-kind table + audit metadata. Preserves the three old actions' audit
 *  action strings so the audit log stays continuous. */
const KIND_META: Record<ShareKind, { table: string; revokeAction: string; bulkAction: string; resourceType: string }> = {
  uir: {
    table: 'uir_share_tokens',
    revokeAction: 'uir.share_link_revoked',
    bulkAction: 'uir.share_links_bulk_revoked_expired',
    resourceType: 'uir_share_tokens',
  },
  ci: {
    table: 'ci_share_tokens',
    revokeAction: 'critical_incident.share_link_revoked',
    bulkAction: 'critical_incident.share_links_bulk_revoked_expired',
    resourceType: 'ci_share_tokens',
  },
  inspection: {
    table: 'inspection_share_tokens',
    revokeAction: 'inspection.share_link_revoked',
    bulkAction: 'inspection.share_links_bulk_revoked_expired',
    resourceType: 'inspection_share_tokens',
  },
}

/** Admin revoke of a single share link by token (kills the public page
 *  immediately). Gated by the reports-admin section's write permission. */
export async function revokeShareToken(kind: ShareKind, token: string): Promise<Result> {
  const gate = await requireAdminSectionEdit('reports-admin', 'revoke share links')
  if (!gate.ok) return { ok: false, error: gate.error }

  const meta = KIND_META[kind]
  const admin = createAdminClient()
  const { error, count } = await (admin as any)
    .from(meta.table)
    .update({ revoked_at: new Date().toISOString() }, { count: 'exact' })
    .eq('token', token)
    .is('revoked_at', null)
  if (error) return { ok: false, error: error.message }

  void logAuditEvent({
    action: meta.revokeAction,
    resourceType: meta.resourceType,
    resourceId: token,
  }).catch(() => {})

  return { ok: true, data: { revoked: count ?? 0 } }
}

/** Bulk-revoke every currently-expired (not-yet-revoked) link for a kind.
 *  Acts DB-wide (not page-scoped): revoked_at IS NULL AND expires_at < now().
 *  Spec §"Bulk action: 'Revoke all expired' per tab." */
export async function revokeExpiredShareTokens(kind: ShareKind): Promise<Result> {
  const gate = await requireAdminSectionEdit('reports-admin', 'revoke share links')
  if (!gate.ok) return { ok: false, error: gate.error }

  const meta = KIND_META[kind]
  const admin = createAdminClient()
  const nowIso = new Date().toISOString()
  const { error, count } = await (admin as any)
    .from(meta.table)
    .update({ revoked_at: nowIso }, { count: 'exact' })
    .is('revoked_at', null)
    .lt('expires_at', nowIso)
  if (error) return { ok: false, error: error.message }

  void logAuditEvent({
    action: meta.bulkAction,
    resourceType: meta.resourceType,
    metadata: { revoked: count ?? 0 },
  }).catch(() => {})

  return { ok: true, data: { revoked: count ?? 0 } }
}
