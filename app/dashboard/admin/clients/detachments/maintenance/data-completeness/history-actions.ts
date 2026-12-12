'use server'

import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { AUDIT_ACTIONS } from '@/lib/audit-log'
import { flattenAuditRowsToEntries, type AuditFlattenRow } from '@/lib/detachments/audit-flatten'

/**
 * Returns the per-field audit history for a detachment, optionally filtered to a
 * single field. Reads from audit_log rows written by D.1 (patchDetachmentFields /
 * updateDetachment) as well as any pre-D.1 rows with the same resource_type.
 *
 * View-gated: requires admin with clients section access (same gate as the page).
 * Returns a discriminated result — never throws to the caller.
 */
export async function getDetachmentFieldHistory(
  detachmentId: string,
  field?: string,
): Promise<{ ok: true; entries: import('@/lib/detachments/audit-flatten').FieldHistoryEntry[] } | { error: string }> {
  try {
    // View gate — redirects (throws NEXT_REDIRECT) if the caller lacks access.
    const access = await requireAdminSection('clients')
    // requireAdminSection also admits a profile with admin_classifications but no admin role; the service-role read below needs the admin tier.
    if (!access.isAdmin) return { error: 'Not authorized to view field history' }

    if (!hasAdminClient()) {
      return { error: 'Audit log unavailable (service role not configured)' }
    }
    if (!detachmentId) return { error: 'Missing detachment id' }

    const admin = createAdminClient()
    const { data: rows, error: qErr } = await (admin as any)
      .from('audit_log')
      .select('actor_id, actor_email, created_at, metadata')
      .eq('resource_type', 'detachment')
      .eq('resource_id', detachmentId)
      .in('action', [
        AUDIT_ACTIONS.detachment.data_remediation,
        AUDIT_ACTIONS.detachment.update,
      ])
      .order('created_at', { ascending: false })
      .limit(50)

    if (qErr) return { error: 'Failed to load field history' }

    const rawRows = (rows ?? []) as AuditFlattenRow[]

    // Resolve actor display names in one batch.
    // Per-detachment audit rows will have only a handful of distinct actors —
    // safely within the .in() limit; never approaches the 100-id URL cap.
    const actorIds = [...new Set(rawRows.map((r) => r.actor_id).filter(Boolean))] as string[]
    const nameById = new Map<string, string>()
    if (actorIds.length > 0) {
      const supabase = await createClient()
      const { data: profs } = await (supabase as any)
        .from('profiles')
        .select('id, full_name')
        .in('id', actorIds)
      for (const p of (profs ?? []) as Array<{ id: string; full_name: string | null }>) {
        if (p.id) nameById.set(p.id, p.full_name ?? '')
      }
    }

    // Fallback chain: resolved profile name → actor_email → 'System'
    function resolveActorName(row: AuditFlattenRow): string {
      if (row.actor_id) {
        const name = nameById.get(row.actor_id)
        if (name) return name
      }
      if (row.actor_email) return row.actor_email
      return 'System'
    }

    const allEntries = flattenAuditRowsToEntries(rawRows, resolveActorName)

    // Filter to the requested field if supplied.
    const filtered = field ? allEntries.filter((e) => e.field === field) : allEntries

    // Cap at 25 most-recent entries (rows are already DESC; flattening preserves order).
    return { ok: true, entries: filtered.slice(0, 25) }
  } catch (e) {
    // Re-throw NEXT_REDIRECT so the redirect() inside requireAdminSection propagates.
    if (
      e != null &&
      typeof (e as Record<string, unknown>).digest === 'string' &&
      ((e as Record<string, unknown>).digest as string).startsWith('NEXT_REDIRECT')
    ) {
      throw e
    }
    return { error: 'Unexpected error loading field history' }
  }
}
