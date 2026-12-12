// The Franchise list: UIRs whose post is a franchise store (send state `skipped_franchise`). One loader behind the admin tab, the SA page,
// the tab / Progress count and both CSV exports. Every function takes the CALLER'S SESSION client and nothing here switches to the
// service role or widens in memory: the `uir_mcdo_sends` row policy is the only scope (an admin sees all; an SA what the policy
// admits, the same reports the SA can already open). A scope change is a policy change, not a loader change.
import 'server-only'

import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export const FRANCHISE_PAGE_SIZE = 50

export type FranchiseFilter = { post: string | null; month: string | null }
export type FranchiseParams = Record<string, string | string[] | undefined>

export type FranchiseRow = {
  id: string
  uirRef: string | null
  /** The incident instant (ISO); shown in PHT. */
  incidentDate: string
  postId: string | null
  postName: string
  incidentType: string | null
  risk: string | null
  guard: string | null
}

export type FranchiseExportRow = FranchiseRow & {
  who: string | null
  what: string | null
  when: string | null
  where: string | null
  why: string | null
  how: string | null
  actionsTaken: string | null
}

export type FranchisePost = { id: string; name: string }

export type FranchisePageData = {
  rows: FranchiseRow[]
  /** Rows matching the filter. */
  total: number
  page: number
  pageSize: typeof FRANCHISE_PAGE_SIZE
  /** Every post with a visible franchise report, whatever the filter (the post picker). */
  posts: FranchisePost[]
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/

/**
 * Absent = null. Supplied but invalid (post not a uuid, month not YYYY-MM, an empty value, a repeated key) = `{ ok: false }`, never
 * null: a malformed post must not widen the list or the export to every franchise report.
 */
export function parseFranchiseFilter(sp: FranchiseParams): { ok: true; filter: FranchiseFilter } | { ok: false } {
  const one = (v: string | string[] | undefined, valid: RegExp, norm: (s: string) => string): { ok: true; value: string | null } | { ok: false } => {
    if (v === undefined) return { ok: true, value: null }
    if (typeof v !== 'string' || !valid.test(v)) return { ok: false }
    return { ok: true, value: norm(v) }
  }
  // Postgres returns lowercase uuids and the loader compares with ===, so an accepted uppercase post id is lowercased here
  const post = one(sp.post, UUID, (s) => s.toLowerCase())
  const month = one(sp.month, MONTH, (s) => s)
  if (!post.ok || !month.ok) return { ok: false }
  return { ok: true, filter: { post: post.value, month: month.value } }
}

/**
 * A route handler's query string as the record a page gets from Next: one value stays a string, several become an array (getAll per
 * key). Never `Object.fromEntries`, which keeps only the last value, so `?post=A&post=B` would export B while the page rejects it.
 */
export function searchParamsRecord(params: URLSearchParams): FranchiseParams {
  const out: FranchiseParams = {}
  for (const key of new Set(params.keys())) {
    const all = params.getAll(key)
    out[key] = all.length === 1 ? all[0] : all
  }
  return out
}

type Sends = { state: string; incident_day: string }
type LightRow = {
  id: string
  uir_ref: string | null
  incident_date: string
  incident_type: string | null
  risk_category: string | null
  detachment_id: string | null
  store_id: string | null
  stores: { name: string | null; detachment_id: string | null } | null
  guards: { full_name: string | null } | null
  uir_mcdo_sends: Sends | Sends[] | null
}
// Every exported column rides with the narrative: a row qualifies, and every CSV field comes, from this one read (the light read only
// selects and orders), so a correction between the reads never exports values that never existed together.
type NarrativeRow = LightRow & {
  who_text: string | null
  what_text: string | null
  when_text: string | null
  where_text: string | null
  why_text: string | null
  how_text: string | null
  actions_taken: string | null
}
type Light = { row: LightRow; postId: string | null; incidentDay: string }

// `guards:employees!guard_id` is the guard embed the UIR page uses.
const LIGHT_COLUMNS =
  'id, uir_ref, incident_date, incident_type, risk_category, detachment_id, store_id, stores(name, detachment_id), guards:employees!guard_id(full_name), uir_mcdo_sends!inner(state, incident_day)'
const NARRATIVE_COLUMNS =
  'id, uir_ref, incident_date, incident_type, risk_category, detachment_id, store_id, stores(name, detachment_id), guards:employees!guard_id(full_name), uir_mcdo_sends!inner(state, incident_day), who_text, what_text, when_text, where_text, why_text, how_text, actions_taken'

/** The sender's rule for a UIR's post: its own, else its store's. */
const effectivePost = (r: Pick<LightRow, 'detachment_id' | 'stores'>): string | null => r.detachment_id ?? r.stores?.detachment_id ?? null
const sendsOf = (r: Pick<LightRow, 'uir_mcdo_sends'>): Sends | null => (Array.isArray(r.uir_mcdo_sends) ? (r.uir_mcdo_sends[0] ?? null) : r.uir_mcdo_sends)

/** Every visible franchise report's light columns (a bounded set: hundreds), past the 1000-row cap, with its effective post. */
async function readLight(supabase: any, pageSize: number): Promise<Light[]> {
  const rows = await fetchAllRows<LightRow>(
    () => supabase.from('guard_uirs').select(LIGHT_COLUMNS).eq('uir_mcdo_sends.state', 'skipped_franchise'),
    pageSize,
    { tiebreak: 'id' },
  )
  return rows.map((row) => ({ row, postId: effectivePost(row), incidentDay: sendsOf(row)?.incident_day ?? '' }))
}

async function postNames(supabase: any, ids: string[], pageSize: number): Promise<Map<string, string>> {
  const rows = await selectAllInChunks<{ id: string; name: string | null }>(
    ids,
    (chunk) => supabase.from('detachments').select('id, name').in('id', chunk),
    { pageSize, tiebreak: 'id' },
  )
  return new Map(rows.map((r) => [r.id, r.name ?? '']))
}

/** The filter, then incident date newest first, id as the tiebreak. `incident_day` is the PHT date, so a report filed late on the
 *  31st UTC that is the 1st in Manila belongs to the new month. */
const matches = (postId: string | null, incidentDay: string, filter: FranchiseFilter): boolean =>
  (filter.post === null || postId === filter.post) && (filter.month === null || incidentDay.startsWith(filter.month))

function choose(all: Light[], filter: FranchiseFilter): Light[] {
  return all
    .filter((l) => matches(l.postId, l.incidentDay, filter))
    .sort((a, b) => Date.parse(b.row.incident_date) - Date.parse(a.row.incident_date) || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0))
}

const UNKNOWN_POST = 'Unknown post'

function toRow(l: Light, names: Map<string, string>): FranchiseRow {
  return {
    id: l.row.id,
    uirRef: l.row.uir_ref,
    incidentDate: l.row.incident_date,
    postId: l.postId,
    postName: (l.postId && names.get(l.postId)) || UNKNOWN_POST,
    incidentType: l.row.incident_type,
    risk: l.row.risk_category,
    guard: l.row.guards?.full_name ?? null,
  }
}

export async function loadFranchisePage(supabase: any, filter: FranchiseFilter, page: number): Promise<FranchisePageData> {
  const all = await readLight(supabase, 1000)
  const chosen = choose(all, filter)
  const requested = Math.max(1, Math.floor(page) || 1)
  const current = Math.min(requested, Math.max(1, Math.ceil(chosen.length / FRANCHISE_PAGE_SIZE)))
  const slice = chosen.slice((current - 1) * FRANCHISE_PAGE_SIZE, current * FRANCHISE_PAGE_SIZE)
  const postIds = [...new Set(all.map((l) => l.postId).filter((p): p is string => !!p))]
  const names = await postNames(supabase, postIds, 1000)
  const posts = postIds.map((id) => ({ id, name: names.get(id) || UNKNOWN_POST })).sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1))
  return { rows: slice.map((l) => toRow(l, names)), total: chosen.length, page: current, pageSize: FRANCHISE_PAGE_SIZE, posts }
}

/** Every matching report with its narrative, for the CSV. `opts.pageSize` lets a test cross a page boundary with a small fixture. */
export async function loadFranchiseAll(supabase: any, filter: FranchiseFilter, opts: { pageSize?: number } = {}): Promise<FranchiseExportRow[]> {
  const pageSize = opts.pageSize ?? 1000
  const chosen = choose(await readLight(supabase, pageSize), filter)
  const narratives = await selectAllInChunks<NarrativeRow>(
    chosen.map((l) => l.row.id),
    (chunk) => supabase.from('guard_uirs').select(NARRATIVE_COLUMNS).in('id', chunk).eq('uir_mcdo_sends.state', 'skipped_franchise'),
    { pageSize, tiebreak: 'id' },
  )
  const byId = new Map(narratives.map((n) => [n.id, n]))
  // the light read's order stays; the post and month are re-derived from the narrative read and a row that no longer matches the filter
  // (or whose narrative can no longer be read) is dropped, never exported half-empty or under its old post
  const kept = chosen.flatMap((l) => {
    const n = byId.get(l.row.id)
    if (!n) return []
    const postId = effectivePost(n)
    const incidentDay = sendsOf(n)?.incident_day ?? ''
    return matches(postId, incidentDay, filter) ? [{ l: { row: n, postId, incidentDay }, n }] : []
  })
  const names = await postNames(supabase, [...new Set(kept.map(({ l }) => l.postId).filter((p): p is string => !!p))], pageSize)
  return kept.map(({ l, n }) => ({ ...toRow(l, names), who: n.who_text, what: n.what_text, when: n.when_text, where: n.where_text, why: n.why_text, how: n.how_text, actionsTaken: n.actions_taken }))
}

/** The unfiltered number of franchise reports the caller can see: a head count, no rows travel (tab badge, Progress line). */
export async function countFranchise(supabase: any): Promise<number> {
  const { count, error } = await supabase.from('uir_mcdo_sends').select('uir_id', { count: 'exact', head: true }).eq('state', 'skipped_franchise')
  if (error) throw new Error('Franchise count unavailable')
  return Number(count) || 0
}
