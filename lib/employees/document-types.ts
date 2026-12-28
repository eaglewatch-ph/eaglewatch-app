// lib/employees/document-types.ts
'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireDocumentEdit } from '@/lib/admin-rbac/document-edit'
import { logAuditEvent } from '@/lib/audit-log'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { requireUser } from '@/lib/auth'

export type DocumentType = {
  id: string
  key: string
  label: string
  default_validity_months: number | null
  requires_expiry: boolean
  is_required: boolean
  applies_to: 'all' | 'supervisor' | 'armed'
  reminder_days: number[]
  sort_order: number
  is_active: boolean
}

// Auth-only, deliberately NOT a role gate: had no check at all (RLS
// qual=true admits any authenticated user). Every legitimate staff surface
// — guard forms, supervisor forms, admin settings — reads this catalog to
// populate its document-type dropdown, so gating it to a specific role would
// break those legitimate callers. It stays low severity because the rows
// are reference data (document type labels + validity months), not employee
// PII, so `requireUser()` (authenticated, any role) is the deliberate,
// documented choice here rather than an oversight — contrast with
// `upsertDocumentType` / `setDocumentTypeActive` below, which mutate the
// catalog and correctly stay behind `requireDocumentEdit()`.
// authz-ok: public-by-design for any authenticated staff account — reference
// catalog (labels/validity months only, no employee PII); requireUser() is
// the intentional ceiling, not an oversight (see comment above).
export async function listDocumentTypes(opts?: { includeInactive?: boolean }): Promise<DocumentType[]> {
  await requireUser()
  const supabase = await createClient()
  let q = (supabase as any)
    .from('document_types')
    .select('id, key, label, default_validity_months, requires_expiry, is_required, applies_to, reminder_days, sort_order, is_active')
    .order('sort_order')
    .order('label')
  if (!opts?.includeInactive) q = q.eq('is_active', true)
  const { data, error } = await q
  if (error) throw error
  return (data ?? []) as DocumentType[]
}

type Result<T = undefined> = { ok: true; data?: T } | { ok: false; error: string }

export async function upsertDocumentType(input: {
  id?: string
  key: string
  label: string
  default_validity_months: number | null
  requires_expiry: boolean
  is_required: boolean
  applies_to: 'all' | 'supervisor' | 'armed'
  reminder_days: number[]
  sort_order: number
}): Promise<Result<{ id: string }>> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return gateRes
  const userId = gateRes.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: 'document_types' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }

  if (!input.key.trim() || !input.label.trim()) return { ok: false, error: 'Key and label are required.' }
  if (input.reminder_days.length !== 3) return { ok: false, error: 'Exactly 3 reminder tiers are required.' }

  const admin = createAdminClient()
  const row = {
    label: input.label.trim(),
    default_validity_months: input.default_validity_months,
    requires_expiry: input.requires_expiry,
    is_required: input.is_required,
    applies_to: input.applies_to,
    reminder_days: input.reminder_days,
    sort_order: input.sort_order,
    updated_at: new Date().toISOString(),
    updated_by: userId,
  }
  let id = input.id
  if (id) {
    // no key: the database locks it once the type exists (#399)
    const { error } = await (admin as any).from('document_types').update(row).eq('id', id)
    if (error) return { ok: false, error: typeFailure(error) }
  } else {
    const { data, error } = await (admin as any)
      .from('document_types').insert({ key: input.key.trim(), ...row, created_by: userId }).select('id').single()
    if (error) return { ok: false, error: error.message }
    id = data.id
  }
  void logAuditEvent({ action: 'employee.document_type.upsert', resourceType: 'document_types', resourceId: id!, metadata: input.id ? {} : { key: input.key.trim() } }).catch(() => {})
  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true, data: { id: id! } }
}

export async function setDocumentTypeActive(id: string, isActive: boolean): Promise<Result> {
  const gateRes = await requireDocumentEdit()
  if (!gateRes.ok) return gateRes
  const admin = createAdminClient()
  const { error } = await (admin as any)
    .from('document_types').update({ is_active: isActive, updated_at: new Date().toISOString(), updated_by: gateRes.userId }).eq('id', id)
  if (error) return { ok: false, error: typeFailure(error) }
  // No revalidatePath: every caller router.refresh()es on success (one render per click).
  return { ok: true }
}

// Fixed messages of the catalog guards (resignation letter #2607, type key #399); everything else keeps the database text.
function typeFailure(error: { message?: string }): string {
  if (error.message?.includes('document_type_key_locked')) return "A document type's key can't be changed."
  if (error.message?.includes('resignation_type_locked')) return "The resignation letter's key, expiry rule and reminder days are fixed and it can't be deleted."
  if (error.message?.includes('resignation_type_not_ready')) return "Resignation letters can't be switched on yet — the reminders they need aren't live."
  return error.message ?? 'Could not save the document type.'
}
