'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { sendIdofAccountingNotice } from '@/lib/idof/accounting-notify'
import { IDOF_ACCOUNTING_EXTRA_EMAILS_KEY, partitionAccountingEmails } from '@/lib/idof/accounting-settings'

/** Manual "Notify accounting" for a straggler IDOF row in the Command Center. */
export async function notifyAccountingForIdof(idofId: string): Promise<{ ok?: true; error?: string }> {
  await requireAdmin()
  const editGate = await requireSectionEdit('clients')
  if (!editGate.ok) return { error: 'You do not have permission to notify accounting.' }

  const supabase = await createClient()
  // Rate-limit: this action fans out email → an abuse vector. Gate per user
  // (mirrors the single-admin-action pattern in training/actions.ts).
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }
  const limit = await gate('default_server_action', `user:${user.id}`, {
    userId: user.id, resourceType: 'idof_entry', resourceId: idofId,
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: entry, error } = await (supabase as any)
    .from('idof_entries')
    .select('id, detachment_id, import_source, detachment:detachments!detachment_id(name)')
    .eq('id', idofId)
    .maybeSingle()
  if (error || !entry) return { error: 'IDOF entry not found.' }
  if (entry.import_source != null) return { error: 'Historical (sheet-sourced) entries do not notify accounting.' }

  try {
    await sendIdofAccountingNotice(supabase, {
      idofId: entry.id,
      detachmentId: entry.detachment_id,
      detachmentName: entry.detachment?.name ?? 'this detachment',
      op: 'update',
    })
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Failed to notify accounting.' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.idof.accounting_notified,
    resourceType: 'idof_entry',
    resourceId: idofId,
    metadata: { source: 'command_center_button' },
  })

  revalidatePath('/dashboard/admin/clients/idof')
  revalidatePath(`/dashboard/admin/clients/detachments/${entry.detachment_id}`)
  return { ok: true }
}

/** Save the accounting-extra-emails app_setting from the Command Center header editor. */
export async function saveIdofAccountingExtraEmails(raw: string): Promise<{ ok?: true; error?: string; savedCount?: number }> {
  await requireAdmin()
  const editGate = await requireSectionEdit('clients')
  if (!editGate.ok) return { error: 'You do not have permission to edit accounting recipients.' }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated.' }
  const limit = await gate('default_server_action', `user:${user.id}`, {
    userId: user.id, resourceType: 'app_setting', resourceId: IDOF_ACCOUNTING_EXTRA_EMAILS_KEY,
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'default_server_action').message }

  const { valid, invalid, normalized } = partitionAccountingEmails(raw)
  if (invalid.length > 0) return { error: `Invalid email address(es): ${[...new Set(invalid)].join(', ')}` }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('app_settings')
    .upsert({ key: IDOF_ACCOUNTING_EXTRA_EMAILS_KEY, value: normalized }, { onConflict: 'key' })
  if (error) return { error: 'Failed to save accounting recipients.' }

  await logAuditEvent({
    action: AUDIT_ACTIONS.idof.accounting_recipients_edit,
    resourceType: 'app_setting',
    resourceId: IDOF_ACCOUNTING_EXTRA_EMAILS_KEY,
    metadata: { count: valid.length },
  })

  revalidatePath('/dashboard/admin/clients/idof')
  return { ok: true, savedCount: valid.length }
}
