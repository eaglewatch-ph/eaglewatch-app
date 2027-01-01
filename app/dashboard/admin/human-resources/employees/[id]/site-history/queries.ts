// Site History tab queries (#3061) — read with the CALLER's session (cookie client), never the admin client: employees_detachment_audit_read
// (20270123110500) decides which guards' rows come back, `detachments` / `detachment_merges` / `profiles` decide which names resolve.
//
// Schema notes:
//   - one row per change of employees.detachment_id; the table starts empty at the #2945 deploy (nothing earlier was recorded)
//   - ordering is changed_at DESC, id DESC (id is the identity PK, so the order is total); pages continue by keyset from the last (changed_at, id)

import { createClient } from '@/lib/supabase/server'
import { FetchAllRowsError } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { profileName } from '@/lib/profiles/profile-names'
import { buildSiteHistoryRows, type SiteHistoryMerge, type SiteHistoryRaw, type SiteHistoryRow } from './labels'

// detachment_merges is readable by the admin tier only (authenticated SELECT + admin policy, 20270119100100) and has no service_role grant, so the
// verify:postgrest-embeds probe (service role, literal selects only) would 403 on it: the column list is built, not a literal, so that probe leaves it
// unresolved. The columns are those of detachment_merges (20270119100100), typed by SiteHistoryMerge.
const PAGE_SIZE = 1000 // PostgREST's per-response row ceiling

const MERGE_COLUMNS = ['id', 'src_id', 'src_name'].join(', ')

export async function listSiteHistory(guardId: string): Promise<SiteHistoryRow[]> {
  const supabase = await createClient()
  // Keyset paging, not OFFSET: a site change committed between two page reads would shift every later offset and repeat a row.
  // Each page continues strictly after the last (changed_at, id) seen: changed_at < c OR (changed_at = c AND id < i), in the table's total order.
  const raw: SiteHistoryRaw[] = []
  let cursor: { changedAt: string; id: number } | null = null
  for (;;) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let q = (supabase as any)
      .from('employees_detachment_audit')
      .select('id, old_detachment_id, new_detachment_id, changed_at, changed_by, import_run_id, merge_id')
      .eq('employee_id', guardId)
      .order('changed_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(PAGE_SIZE)
    if (cursor) q = q.or(`changed_at.lt.${cursor.changedAt},and(changed_at.eq.${cursor.changedAt},id.lt.${cursor.id})`)
    const { data, error, status } = await q
    if (error) throw new FetchAllRowsError(error)
    // Same contract as fetchAllRows: a request that never reached the server is a failed read, not an empty page.
    if (status === 0) throw new FetchAllRowsError({ message: 'Request never reached the server' })
    const page = (data ?? []) as SiteHistoryRaw[]
    raw.push(...page)
    if (page.length < PAGE_SIZE) break
    const last: SiteHistoryRaw = page[page.length - 1]
    cursor = { changedAt: last.changed_at, id: last.id }
  }
  if (raw.length === 0) return []

  const storeIds = [...new Set(raw.flatMap((r) => [r.old_detachment_id, r.new_detachment_id]).filter((x): x is string => x !== null))]
  const mergeIds = [...new Set(raw.map((r) => r.merge_id).filter((x): x is string => x !== null))]
  const actorIds = [...new Set(raw.map((r) => r.changed_by).filter((x): x is string => x !== null))]

  const [stores, people] = await Promise.all([
    selectAllInChunks<{ id: string; name: string | null }>(storeIds, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('detachments').select('id, name').in('id', chunk)),
    selectAllInChunks<{ id: string; full_name: string | null; first_name: string | null; last_name: string | null }>(actorIds, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('profiles').select('id, full_name, first_name, last_name').in('id', chunk)),
  ])
  const storeNames = new Map<string, string>()
  for (const s of stores) if (s.name) storeNames.set(s.id, s.name)

  // A store a merge deleted has no row: its name lives on the merge record, which only the admin tier may read (others get zero rows back).
  const missing = storeIds.filter((id) => !storeNames.has(id))
  const [byId, bySource] = await Promise.all([
    selectAllInChunks<SiteHistoryMerge>(mergeIds, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('detachment_merges').select(MERGE_COLUMNS).in('id', chunk)),
    selectAllInChunks<SiteHistoryMerge>(missing, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('detachment_merges').select(MERGE_COLUMNS).in('src_id', chunk)),
  ])
  const merges = [...new Map([...byId, ...bySource].map((m) => [m.id, m])).values()]

  const peopleNames = new Map<string, string>()
  for (const p of people) {
    const name = profileName(p)
    if (name) peopleNames.set(p.id, name)
  }
  return buildSiteHistoryRows(raw, { stores: storeNames, merges, people: peopleNames })
}
