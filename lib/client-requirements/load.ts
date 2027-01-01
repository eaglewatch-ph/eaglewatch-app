import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { REQUIREMENT_COLUMNS, type RequirementValues } from './fields'
import { toRequirementValues } from './resolve'

export type ClientRequirementsRow = { client_id: string; values: RequirementValues; version: number }

const COLS = ['id', 'client_id', 'version', ...REQUIREMENT_COLUMNS].join(', ')

/** Every client's requirements (one row per client), by client id. Throws on a failed read: a missing row would read as "the client asks nothing". */
export async function loadClientRequirements(sb: SupabaseClient): Promise<Map<string, ClientRequirementsRow>> {
  const rows = await fetchAllRows<Record<string, unknown>>(() => sb.from('client_requirements').select(COLS))
  return new Map(
    rows.map((r) => [r.client_id as string, { client_id: r.client_id as string, values: toRequirementValues(r), version: Number(r.version) }]),
  )
}
