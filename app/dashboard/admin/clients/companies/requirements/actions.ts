'use server'

import type { SupabaseClient } from '@supabase/supabase-js'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { REQUIREMENT_COLUMNS, type RequirementValues } from '@/lib/client-requirements/fields'
import { toRequirementValues } from '@/lib/client-requirements/resolve'

const LOAD_FAILED = "Couldn't load the client's requirements"

/** One client's requirements, for the detachment form's "same as client". `values: null` = the client has none recorded. */
export async function loadRequirementDefaults(
  clientId: string,
): Promise<{ ok: true; values: RequirementValues | null } | { error: string }> {
  await requireAdmin()
  if (!canViewSection(await getAdminAccess(), 'clients')) return { error: LOAD_FAILED }
  const supabase = (await createClient()) as unknown as SupabaseClient
  const { data, error } = await supabase
    .from('client_requirements').select(REQUIREMENT_COLUMNS.join(', ')).eq('client_id', clientId).maybeSingle()
  if (error) {
    console.error('[requirements] could not load the client defaults', { clientId, error })
    return { error: LOAD_FAILED }
  }
  return { ok: true, values: data ? toRequirementValues(data as unknown as Record<string, unknown>) : null }
}
