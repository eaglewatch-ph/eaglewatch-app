'use server'
// Client Groups CRUD (spec §3.2). Gate pair: requireAdmin() + requireAdminSectionEdit('clients', …) in EVERY export
// (scripts/check-action-authz.mjs is per-export). created_by is filled by the column default; sessions cannot write it.
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { normalizeGroupName } from '@/lib/clients/client-identity'

const COMPANIES = '/dashboard/admin/clients/companies'
const GROUPS = '/dashboard/admin/clients/companies/groups'
const DETACHMENTS = '/dashboard/admin/clients/detachments' // [id] profile pages show the group name
const LABEL = 'manage client groups'

function checkName(raw: string): { name: string } | { error: string } {
  const name = normalizeGroupName(raw)
  if (!name) return { error: 'Group name is required' }
  if (name.length > 120) return { error: 'Group name must be 120 characters or fewer' }
  return { name }
}

export const createClientGroup = withRateLimit(null, async (_user, rawName: string):
  Promise<{ ok: true; id: string; name: string; existed: boolean } | { error: string }> => {
  await requireAdmin()
  const gate = await requireAdminSectionEdit('clients', LABEL)
  if (!gate.ok) return { error: gate.error }
  const checked = checkName(rawName)
  if ('error' in checked) return checked
  const supabase = await createClient()
  // Targeted case-insensitive lookup, not "read all groups": never limited to the first 1,000 rows. PostgREST rewrites
  // '*' to '%' in like/ilike values, so '*' is mapped to the single-char wildcard '_' (with \ % _ escaped) and the
  // exact match is picked in JS: the pattern can only over-match, never miss, and a wildcard hit is never returned.
  const findExisting = async () => {
    const pattern = checked.name.replace(/[\\%_]/g, (m) => '\\' + m).replace(/\*/g, '_')
    const { data, error } = await (supabase as any).from('client_groups').select('id, name').ilike('name', pattern).limit(5)
    if (error) return { error }
    const want = checked.name.toLowerCase()
    const hit = ((data ?? []) as { id: string; name: string }[]).find((r) => r.name.toLowerCase() === want)
    return { hit }
  }
  const first = await findExisting()
  if ('error' in first && first.error) {
    console.error('[createClientGroup] read failed', { error: first.error })
    return { error: 'Couldn’t add the group — try again.' }
  }
  if (first.hit) return { ok: true, id: first.hit.id, name: first.hit.name, existed: true }
  const { data: inserted, error } = await (supabase as any)
    .from('client_groups').insert({ name: checked.name }).select('id, name').single()
  if (error?.code === '23505') {
    const again = await findExisting()
    if ('hit' in again && again.hit) return { ok: true, id: again.hit.id, name: again.hit.name, existed: true }
  }
  if (error || !inserted) {
    console.error('[createClientGroup] insert failed', { error })
    return { error: 'Couldn’t add the group — try again.' }
  }
  await logAuditEvent({ action: AUDIT_ACTIONS.client_group.create, resourceType: 'client_group', resourceId: inserted.id, metadata: {} })
  // No revalidatePath: called from inside the company form (same reason as quickAddClient); the picker adds it locally.
  return { ok: true, id: inserted.id as string, name: inserted.name as string, existed: false }
})

export const renameClientGroup = withRateLimit(null, async (_user, id: string, rawName: string): Promise<{ ok: true; name: string } | { error: string }> => {
  await requireAdmin()
  const gate = await requireAdminSectionEdit('clients', LABEL)
  if (!gate.ok) return { error: gate.error }
  const checked = checkName(rawName)
  if ('error' in checked) return checked
  const supabase = await createClient()
  const { data, error } = await (supabase as any).from('client_groups').update({ name: checked.name }).eq('id', id).select('id').maybeSingle()
  if (error?.code === '23505') return { error: 'Another group already has that name.' }
  if (error) {
    console.error('[renameClientGroup] update failed', { error, group_id: id })
    return { error: 'Could not rename this group. Reload and try again.' }
  }
  if (!data) return { error: 'That group no longer exists. Reload.' }
  await logAuditEvent({ action: AUDIT_ACTIONS.client_group.rename, resourceType: 'client_group', resourceId: id, metadata: { group_id: id } })
  revalidatePath(COMPANIES)
  revalidatePath(GROUPS)
  revalidatePath(DETACHMENTS, 'layout')
  return { ok: true, name: checked.name }
})

export const deleteClientGroup = withRateLimit(null, async (_user, id: string): Promise<{ ok: true; members: number } | { error: string }> => {
  await requireAdmin()
  const gate = await requireAdminSectionEdit('clients', LABEL)
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()
  const { count, error: countError } = await (supabase as any).from('clients').select('id', { count: 'exact', head: true }).eq('client_group_id', id)
  // The count goes into the audit row and the UI said "N companies": an unknown count must not delete and record 0.
  if (countError) {
    console.error('[deleteClientGroup] member count failed', { error: countError, group_id: id })
    return { error: 'Could not delete this group. Reload and try again.' }
  }
  const { data: deleted, error } = await (supabase as any).from('client_groups').delete().eq('id', id).select('id')
  if (error) {
    console.error('[deleteClientGroup] delete failed', { error, group_id: id })
    return { error: 'Could not delete this group. Reload and try again.' }
  }
  if (!((deleted ?? []) as unknown[]).length) return { error: 'That group no longer exists. Reload.' }
  await logAuditEvent({ action: AUDIT_ACTIONS.client_group.delete, resourceType: 'client_group', resourceId: id, metadata: { members: count ?? 0 } })
  revalidatePath(COMPANIES)
  revalidatePath(GROUPS)
  revalidatePath(DETACHMENTS, 'layout')
  return { ok: true, members: count ?? 0 }
})
