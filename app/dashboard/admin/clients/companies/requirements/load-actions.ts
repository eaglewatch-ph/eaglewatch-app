'use server'

// The two READ-ONLY loaders of client requirements. Writes live in ./actions.ts.
import type { SupabaseClient } from '@supabase/supabase-js'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { REQUIREMENT_COLUMNS, type RequirementUnitId, type RequirementValues } from '@/lib/client-requirements/fields'
import { loadRequirementEvidence } from '@/lib/client-requirements/evidence'
import { toRequirementValues } from '@/lib/client-requirements/resolve'
import { buildUnitFacts, type UnitFacts } from '@/lib/client-requirements/suggest'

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

export type RequirementEditorData = {
  values: RequirementValues | null
  /** 0 = the client has no requirements yet. */
  version: number
  facts: Record<RequirementUnitId, UnitFacts>
}

/** What the client's editor opens with: the current values and version, and what the app and the sheet say about the client's sites. */
export async function loadRequirementEditor(clientId: string): Promise<({ ok: true } & RequirementEditorData) | { error: string }> {
  await requireAdmin()
  const gate = await requireAdminSectionEdit('clients', "set a client's requirements")
  if (!gate.ok) return { error: gate.error }
  if (!canViewSection(gate.access, 'clients')) return { error: LOAD_FAILED }
  const supabase = (await createClient()) as unknown as SupabaseClient
  try {
    const [current, evidence] = await Promise.all([
      supabase.from('client_requirements').select(['version', ...REQUIREMENT_COLUMNS].join(', ')).eq('client_id', clientId).maybeSingle(),
      loadRequirementEvidence(supabase, clientId),
    ])
    if (current.error) throw current.error
    const row = current.data as unknown as Record<string, unknown> | null
    return {
      ok: true,
      values: row ? toRequirementValues(row) : null,
      version: row ? Number(row.version) : 0,
      facts: buildUnitFacts(evidence.dets, evidence.sheet, evidence.uniformCanon),
    }
  } catch (error) {
    console.error('[requirements] could not load the client editor', { clientId, error })
    return { error: LOAD_FAILED }
  }
}
