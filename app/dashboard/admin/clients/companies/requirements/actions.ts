'use server'

// The one write of a client's requirements. Read loaders live in ./load-actions.ts.
import { revalidatePath } from 'next/cache'
import type { SupabaseClient } from '@supabase/supabase-js'
import { requireAdmin } from '@/lib/auth'
import { canViewSection } from '@/lib/admin-rbac/access'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { createClient } from '@/lib/supabase/server'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { REQUIREMENT_COLUMNS, changedRequirementUnits } from '@/lib/client-requirements/fields'
import { parseRequirementValues, type RequirementInputs } from '@/lib/client-requirements/parse'
import { toRequirementValues } from '@/lib/client-requirements/resolve'

const PAGE = '/dashboard/admin/clients/companies/requirements'
const SAVE_FAILED = 'Could not save the requirements. Try again.'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type SaveInput = { clientId: string; expectedVersion: number; values: RequirementInputs; follow: boolean }
type SaveResult = { ok: true; version: number; followed: number } | { error: string; conflict?: true }

export const saveClientRequirements = withRateLimit(null, async (_user, input: SaveInput): Promise<SaveResult> => {
  await requireAdmin()
  const gate = await requireAdminSectionEdit('clients', "set a client's requirements")
  if (!gate.ok) return { error: gate.error }
  if (!canViewSection(gate.access, 'clients')) return { error: "Only admins who can view Clients can set a client's requirements" }

  const { clientId, expectedVersion, values: inputs, follow } = input
  if (!UUID.test(clientId) || !Number.isInteger(expectedVersion) || expectedVersion < 0 || !inputs || typeof inputs !== 'object') {
    return { error: SAVE_FAILED }
  }
  const fd = new FormData()
  for (const column of REQUIREMENT_COLUMNS) fd.set(column, String(inputs[column] ?? ''))
  const parsed = parseRequirementValues(fd, undefined, 'Not set')
  if ('error' in parsed) return parsed

  const supabase = (await createClient()) as unknown as SupabaseClient
  // Read first, for the audit's field names. A save that raced past this read is refused by the version check.
  const before = await supabase.from('client_requirements').select(REQUIREMENT_COLUMNS.join(', ')).eq('client_id', clientId).maybeSingle()
  if (before.error) {
    console.error('[requirements] could not read before saving', { clientId, error: before.error })
    return { error: SAVE_FAILED }
  }
  const { data, error } = await supabase.rpc('save_client_requirements', {
    p_client_id: clientId, p_expected_version: expectedVersion, p_values: parsed.values, p_follow: follow === true,
  })
  if (error) {
    console.error('[requirements] save failed', { clientId, error })
    // A lock clash with a detachment save (a main / sub link can meet it): nothing was written.
    if (error.code === '55P03' || error.code === '40P01') return { error: 'Someone is saving a detachment of this company. Try again.' }
    return { error: SAVE_FAILED }
  }
  const res = data as { conflict: boolean; version: number; followed_ids: string[]; followed: Record<string, number> }
  if (res.conflict) {
    revalidatePath(PAGE)
    return { error: 'These requirements changed since you opened them. Reload.', conflict: true }
  }
  // Field names, ids and counts only: values can hold people's names.
  await logAuditEvent({
    action: AUDIT_ACTIONS.client.requirements_update,
    resourceType: 'client',
    resourceId: clientId,
    metadata: {
      fields: changedRequirementUnits(toRequirementValues((before.data ?? {}) as unknown as Record<string, unknown>), parsed.values),
      followed_ids: res.followed_ids,
      followed: res.followed,
    },
  })
  revalidatePath(PAGE)
  return { ok: true, version: res.version, followed: res.followed_ids.length }
})
