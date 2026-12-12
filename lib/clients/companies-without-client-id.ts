// "Companies without a Client ID" for the Monday data-completeness digest: active companies (at least one
// operational / single-post site, the same set the digest's gap sites come from) whose clients.client_number
// is still null. Company-level on purpose: a per-site REMEDIATION_FIELDS entry would list ~650 sites for ~91 companies.
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { MissingClientIds } from '@/lib/detachments/data-completeness-digest'

const SAMPLE_SIZE = 5

/** `null` = unknown (the read failed): the digest then omits the line and keeps its cursor. Never throws. */
export async function loadCompaniesWithoutClientId(
  supabase: SupabaseClient,
  activeClientIds: ReadonlySet<string>,
): Promise<MissingClientIds | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = supabase as any
    const rows = await fetchAllRows<{ id: string; name: string }>(
      () => sb.from('clients').select('id, name').is('client_number', null).order('name'),
    )
    const names = rows.filter((r) => activeClientIds.has(r.id)).map((r) => r.name)
    names.sort((a, b) => a.localeCompare(b))
    return { count: names.length, sample: names.slice(0, SAMPLE_SIZE) }
  } catch (error) {
    console.error('[data-completeness-digest] companies without Client ID read failed', { error })
    return null
  }
}
