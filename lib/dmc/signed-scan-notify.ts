// lib/dmc/signed-scan-notify.ts
// In-app PERSONAL notice to each Manhour admin and manager when a Security Assistant attaches a signed copy of a DMC (registry key
// dmc.signed_scan_by_sa, source 'personal', migration 20270120150000): one notifications row per recipient, never the shared admin inbox (that
// row is visible to every admin, outside Manhour too). Server-only, NOT a 'use server' module (no authorization of its own; the SA action gates
// first). Pattern: website.lead_assigned (website-leads/actions.ts). A failed notice is logged (constant message + ids) and never fails the upload it follows.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveDispatch } from '@/lib/notifications/dispatch'
import { canViewSection, type AdminAccess } from '@/lib/admin-rbac/access'
import { isAdminRole } from '@/lib/roles'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { AdminClassification } from '@/lib/admin-rbac/sections'

// The audience is resolved by classification only, so an admin whose classification is barred from the DMC section (a read or all restriction) would
// still be sent the store and period, and so would an active non-admin who kept a manhour classification (canViewSection never checks the role).
// Keep only the admin-tier recipients canViewSection admits for BOTH the Manhour hub (app/dashboard/admin/manhour/layout.tsx gates on `manhour`, so a notice link
// would bounce an admin restricted there) and its DMC section. Fails closed: a failed read sends nothing, or throws with `strict` (the daily cron reports a failed run
// instead of a healthy one with nothing sent). The profile read is chunked (no 100+ UUIDs in one .in).
export async function recipientsWhoCanViewDmc(admin: any, ids: string[], opts: { strict?: boolean } = {}): Promise<string[]> {
  if (ids.length === 0) return []
  type ProfileRow = { id: string; status: string | null; roles: string[] | null; admin_classifications: string[] | null }
  let profileRows: ProfileRow[]
  let restrictions: { data: unknown; error: unknown }
  try {
    ;[profileRows, restrictions] = await Promise.all([
      selectAllInChunks<ProfileRow>(ids, (chunk) => admin.from('profiles').select('id, roles, admin_classifications, status').in('id', chunk)),
      admin.from('admin_section_restrictions').select('classification, section_key, restricted_action'),
    ])
  } catch (e) {
    if (opts.strict) throw e
    console.error('[dmc] signed copy notice not sent: recipient access lookup failed')
    return []
  }
  if (restrictions.error || !Array.isArray(restrictions.data)) {
    if (opts.strict) throw new Error('recipient access lookup failed')
    console.error('[dmc] signed copy notice not sent: recipient access lookup failed')
    return []
  }
  const barred = new Set<string>((restrictions.data as Array<{ classification: string; section_key: string; restricted_action: string }>)
    .map((r) => `${r.classification}:${r.section_key}:${r.restricted_action}`))
  return profileRows
    .filter((p) => {
      if (p.status !== 'active' || !isAdminRole(p.roles ?? [])) return false
      const access = {
        userId: p.id, roles: p.roles ?? [], isSuperAdmin: (p.roles ?? []).includes('super_admin'), isDepartmentManager: (p.roles ?? []).includes('department_manager'),
        classifications: (p.admin_classifications ?? []) as AdminClassification[], restrictions: barred,
      } as AdminAccess
      return canViewSection(access, 'manhour') && canViewSection(access, 'manhour-dmc')
    })
    .map((p) => p.id)
}

export async function notifyDmcSignedBySa(i: { detachmentId: string; periodCode: string; periodType: string; documentId: string; replaced: boolean }): Promise<void> {
  try {
    // skip = switched off in Settings; legacy = the registry is not routing it. Either way nothing is sent: there is no legacy audience for this notice,
    // and falling back to every admin would put the store and period in front of admins outside Manhour.
    const dispatch = await resolveDispatch('personal', 'dmc.signed_scan_by_sa', { detachmentId: i.detachmentId }, 'sa-payroll')
    if (dispatch.mode !== 'registry') {
      if (dispatch.mode === 'legacy') console.warn('[dmc] signed copy notice not sent: the registry is not routing it', { document_id: i.documentId })
      return
    }
    const admin = createAdminClient() as any
    const recipientIds = await recipientsWhoCanViewDmc(admin, dispatch.recipientIds)
    if (recipientIds.length === 0) return
    const { data } = await admin.from('detachments').select('name').eq('id', i.detachmentId).maybeSingle()
    const name = (data as { name?: string } | null)?.name ?? null
    const what = i.periodType === 'billing' ? 'billing' : 'payroll'
    const payload = {
      detachment_id: i.detachmentId, detachment_name: name, period_code: i.periodCode, document_id: i.documentId, period_type: i.periodType, replaced: i.replaced,
      title: `${i.replaced ? 'Signed DMC replaced' : 'Signed DMC attached'} by the SA${name ? ` · ${name}` : ''}`,
      body: `The Security Assistant ${i.replaced ? 'replaced the signed copy of' : 'attached the signed copy of'} the ${what} DMC for period ${i.periodCode}. ${i.replaced ? 'The earlier copy stays in the history. ' : ''}Open the DMC to check it.`,
    }
    const { error } = await admin.from('notifications').insert(
      recipientIds.map((rid: string) => ({ recipient_id: rid, kind: 'dmc.signed_scan_by_sa', payload })),
    )
    if (error) console.error('[dmc] signed copy notice insert failed', { document_id: i.documentId, error })
  } catch (error) {
    console.error('[dmc] signed copy notice failed', { document_id: i.documentId, error })
  }
}
