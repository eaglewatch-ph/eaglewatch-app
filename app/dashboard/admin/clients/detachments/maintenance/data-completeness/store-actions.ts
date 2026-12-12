'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { validateStorePatch, type StoreRemediationPatch } from '@/lib/stores/remediation'
import { revalidatePath } from 'next/cache'
import { DATA_COMPLETENESS_HREF } from '@/lib/detachments/data-completeness-href'

export async function patchStoreFields(
  id: string,
  patch: StoreRemediationPatch,
): Promise<{ ok: true } | { error: string }> {
  const gate = await requireAdminSectionEdit('clients', 'edit store master data')
  if (!gate.ok) return { error: gate.error }
  if (!id) return { error: 'Missing store id' }

  const v = validateStorePatch(patch)
  if ('error' in v) return { error: v.error }

  const supabase = await createClient()

  const { error } = await (supabase as any).from('stores').update(v.update).eq('id', id)
  if (error) return { error: error.message }

  await logAuditEvent({
    action: AUDIT_ACTIONS.store.data_remediation,
    resourceType: 'store',
    resourceId: id,
    metadata: { fields: Object.keys(v.update) },
  })

  revalidatePath(DATA_COMPLETENESS_HREF)
  return { ok: true }
}

export async function bulkPatchStoreFields(
  ids: string[],
  patch: StoreRemediationPatch,
): Promise<{ ok: true; count: number } | { error: string }> {
  const gate = await requireAdminSectionEdit('clients', 'bulk-edit store fields')
  if (!gate.ok) return { error: gate.error }

  if (!ids?.length) return { error: 'No stores selected' }
  const uniqueIds = [...new Set(ids)]
  if (uniqueIds.length > 500) return { error: 'Too many stores selected (max 500)' }

  const v = validateStorePatch(patch)
  if ('error' in v) return { error: v.error }

  const supabase = await createClient()

  // Chunk into groups of ≤50 to avoid URL-length limits on .in() filters.
  const chunks: string[][] = []
  for (let i = 0; i < uniqueIds.length; i += 50) chunks.push(uniqueIds.slice(i, i + 50))

  // Serial loop with early-exit: deterministic commit order, partial-failure reporting.
  let applied = 0
  let failMsg: string | null = null
  for (const c of chunks) {
    const { error } = await (supabase as any).from('stores').update(v.update).in('id', c)
    if (error) { failMsg = error.message; break }
    applied += c.length
  }

  // Audit + revalidate whatever actually committed so a partial write still leaves a trail.
  if (applied > 0) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.store.data_remediation,
      resourceType: 'store',
      metadata: { count: applied, fields: Object.keys(v.update) },
    })
    revalidatePath(DATA_COMPLETENESS_HREF)
  }

  if (failMsg) {
    return {
      error: applied > 0
        ? `Applied to ${applied} of ${uniqueIds.length} stores, then stopped: ${failMsg}. Refresh and re-run to finish the rest.`
        : failMsg,
    }
  }
  return { ok: true, count: applied }
}
