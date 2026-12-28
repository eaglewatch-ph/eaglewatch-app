// lib/employees/permanent-out.ts
//
// The permanent-out (Tier IV) supervisor / SA record: one typed row per person.
// Server-side: shared by the Permanent Out tab and its CSV export.
//
// Reads live from employees (authoritative), joined to their supervising
// assignment (detachment_supervisors) for position + detachment + allowance,
// and to employees_status_audit for the date they went out.
// Going permanent-out deletes the person's detachment_supervisors rows
// (trg_clear_supervisor_assignment_on_permanent_out), and employees.detachment_id is
// normally empty by then too. That trigger saves what it deletes in supervisor_exit_snapshots; the anomalies page that clears
// leftover rows (clear_permanent_out_assignments) writes there too, for someone with no saved row yet. The posts of the person's
// NEWEST exit (every row sharing the greatest exited_at) win over every other source, the highest rank shown as last with
// its position and rate exactly as saved (the rate in force on the exit day, or none), the rest listed as other posts. A newest exit with no post, or none at all
// (they left before the table existed), falls back to what else survives:
// detachment = assignment, else the latest
// allowance record, else employees.detachment_id, else the last closed episode;
// position = assignment, else employees.position.
// date out = the latest permanent-out status row, else the end of the latest closed employment episode.
//
// The whole cohort is read (it is small and grows slowly), because sorting and
// filtering need every person. EVERY failed read throws: a swallowed one would
// show blank cells ("none received") or a short list as if it were complete.

import { formatAllowance } from '@/lib/allowance/format'
import { positionRank } from '@/lib/allowance/types'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { phtDateOf } from '@/lib/datetime/pht'
import { EMPLOYEE_INACTIVE_STATUSES, isPermanentOutStatus } from '@/lib/employee-statuses'
import { pickLastClosedDetachment } from '@/lib/episodes/effective-detachment'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export const PERMANENT_OUT_PAGE_SIZE = 50

export type PermanentOutPost = {
  /** null: a post saved at the exit whose store row has been deleted since. */
  detachmentId: string | null
  name: string | null
  /** The rate saved at the exit, else the latest saved rate for this person at this post; as stored. */
  clientRate: string | null
  agencyRate: string | null
}

export type PermanentOutRow = {
  id: string
  fullName: string | null
  guardCode: string | null
  previousGuardCodes: string[]
  status: string
  position: string | null
  lastDetachmentId: string | null
  lastDetachmentName: string | null
  /** The rate saved at the exit, else the latest saved rate at the last detachment; as stored. */
  clientRate: string | null
  agencyRate: string | null
  /** The other posts saved at the exit, and other detachments from assignments and allowance records, by name. */
  otherPosts: PermanentOutPost[]
  /** YYYY-MM-DD: the PHT day of the latest permanent-out status row, else the employment history's end date. */
  dateOut: string | null
  dateOutSource: 'status_change' | 'employment_history' | null
}

type ExitRow = {
  id: string
  employee_id: string
  exited_at: string
  detachment_id: string | null
  detachment_name: string | null
  position: string | null
  client_subsidized: string | null
  agency_subsidized: string | null
}

/**
 * End date of the latest closed stint, for people with no status row. None while an episode is still open (they came back,
 * so an older end date is not when they went out). Needs no detachment, unlike the last-detachment rule. `end_date` is a
 * date column: returned as stored, never parsed. Prior-code markers (`legacy_array`) are not stints.
 */
function latestClosedEndDate(episodes: { end_date: string | null; exit_reason: string | null; source: string | null }[]): string | null {
  if (episodes.some((e) => e.exit_reason === null)) return null
  let latest: string | null = null
  for (const e of episodes) {
    if (e.end_date && e.source !== 'legacy_array' && (!latest || e.end_date > latest)) latest = e.end_date
  }
  return latest
}

export async function loadPermanentOut(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
): Promise<PermanentOutRow[]> {
  // Base: every permanent-out supervisor/SA (guarantees people with no assignment).
  const employees = await fetchAllRows<any>(() => // eslint-disable-line @typescript-eslint/no-explicit-any
    supabase
      .from('employees')
      .select('id, full_name, guard_code, previous_guard_codes, status, position, detachment_id, detachments!detachment_id(name)')
      .in('employee_type', ['supervisor', 'sa'])
      .in('status', [...EMPLOYEE_INACTIVE_STATUSES]))
  const empIds = employees.map((e) => e.id as string)

  // Chunked by employee_id (the record grows unbounded); per-employee rows stay within one chunk so the ordering-dependent
  // dedup below is unaffected. Unique `id` tiebreak is appended after the orders below.
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const [dsRows, allowanceRows, auditRows, episodeRows, exitRows] = await Promise.all([
    selectAllInChunks<any>(empIds, (chunk) =>
      supabase
        .from('detachment_supervisors')
        .select('employee_id, position, detachment_id, detachments!detachment_id(name)')
        .in('employee_id', chunk)),
    selectAllInChunks<any>(empIds, (chunk) =>
      supabase
        .from('detachment_supervisor_allowance')
        .select('employee_id, detachment_id, client_subsidized, agency_subsidized, detachments!detachment_id(name)')
        .in('employee_id', chunk)
        // Effective-dated: order ascending so the last write into allowByKey wins
        // = the latest range (the "before permanent out" figure).
        .order('effective_from', { ascending: true })
        // same start: the later-updated row wins, then the greater id (the paging tiebreak): as security-assistants/page.tsx
        .order('updated_at', { ascending: true, nullsFirst: true })),
    selectAllInChunks<any>(empIds, (chunk) =>
      supabase
        .from('employees_status_audit')
        .select('employee_id, new_status, changed_at')
        .in('employee_id', chunk)
        .in('new_status', [...EMPLOYEE_INACTIVE_STATUSES])
        .order('changed_at', { ascending: false })),
    selectAllInChunks<any>(empIds, (chunk) =>
      supabase
        .from('employee_employment_episodes')
        .select('employee_id, detachment_id, end_date, start_date, created_at, exit_reason, source, detachments:detachment_id(name)')
        .in('employee_id', chunk)),
    selectAllInChunks<ExitRow>(empIds, (chunk) =>
      supabase
        .from('supervisor_exit_snapshots')
        .select('id, employee_id, exited_at, detachment_id, detachment_name, position, client_subsidized, agency_subsidized')
        .in('employee_id', chunk)),
  ])

  // Primary assignment per employee = highest rank (lowest positionRank number).
  type Primary = { position: string | null; detachment_id: string | null; detachment_name: string | null }
  const primaryByEmp = new Map<string, Primary>()
  // Every detachment an assignment or allowance record names, per person (id → name).
  const postsByEmp = new Map<string, Map<string, string | null>>()
  const addPost = (empId: string, detId: string | null, name: string | null) => {
    if (!detId) return
    const posts = postsByEmp.get(empId) ?? new Map<string, string | null>()
    posts.set(detId, name ?? posts.get(detId) ?? null)
    postsByEmp.set(empId, posts)
  }
  for (const r of dsRows) {
    addPost(r.employee_id, r.detachment_id, r.detachments?.name ?? null)
    const cur = primaryByEmp.get(r.employee_id)
    if (!cur || positionRank(r.position) < positionRank(cur.position)) {
      primaryByEmp.set(r.employee_id, {
        position: r.position ?? null,
        detachment_id: r.detachment_id ?? null,
        detachment_name: r.detachments?.name ?? null,
      })
    }
  }

  const allowByKey = new Map<string, { client: string | null; agency: string | null }>()
  // rows are ordered ascending → the last per employee is the latest record; its detachment is the fallback "last detachment".
  const latestAllowDetByEmp = new Map<string, { id: string; name: string | null }>()
  for (const a of allowanceRows) {
    addPost(a.employee_id, a.detachment_id, a.detachments?.name ?? null)
    latestAllowDetByEmp.set(a.employee_id, { id: a.detachment_id, name: a.detachments?.name ?? null })
    allowByKey.set(`${a.detachment_id}:${a.employee_id}`, {
      client: a.client_subsidized ?? null,
      agency: a.agency_subsidized ?? null,
    })
  }

  const dateOutByEmp = new Map<string, string>()
  for (const r of auditRows) {
    // rows are ordered changed_at DESC → first seen per employee is the latest.
    if (!dateOutByEmp.has(r.employee_id)) dateOutByEmp.set(r.employee_id, r.changed_at)
  }

  const episodesByEmp = new Map<string, any[]>()
  for (const r of episodeRows) {
    const list = episodesByEmp.get(r.employee_id)
    if (list) list.push(r)
    else episodesByEmp.set(r.employee_id, [r])
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */

  // The newest exit per person. One server writes exited_at in one format, so the strings compare in time order.
  const exitByEmp = new Map<string, ExitRow[]>()
  for (const r of exitRows) {
    const rows = exitByEmp.get(r.employee_id)
    if (!rows || r.exited_at > rows[0].exited_at) exitByEmp.set(r.employee_id, [r])
    else if (r.exited_at === rows[0].exited_at) rows.push(r)
  }

  return employees.map((e) => {
    const primary = primaryByEmp.get(e.id)
    const latestAllow = latestAllowDetByEmp.get(e.id)
    const episodes = episodesByEmp.get(e.id) ?? []
    const episode = pickLastClosedDetachment(episodes)
    // The posts saved at the newest exit, highest rank first; empty when that exit had none on record, or none was saved.
    const saved = (exitByEmp.get(e.id) ?? [])
      .filter((r) => r.detachment_id || r.detachment_name || r.position)
      .sort((a, b) => positionRank(a.position) - positionRank(b.position)
        || (a.detachment_name ?? '').localeCompare(b.detachment_name ?? '') || a.id.localeCompare(b.id))
    const [last, ...savedOthers] = saved
    const detId: string | null = last ? last.detachment_id
      : (primary?.detachment_id ?? latestAllow?.id ?? e.detachment_id ?? episode?.detachment_id ?? null)
    const detName: string | null = last ? last.detachment_name
      : primary?.detachment_id ? primary.detachment_name
      : latestAllow ? latestAllow.name
      : e.detachment_id ? (e.detachments?.name ?? null)
      : (episode?.detachments?.name ?? null)
    // A saved post keeps its own rate, a null one included: no other or later rate stands in for it.
    const allow = !last && detId ? allowByKey.get(`${detId}:${e.id}`) : undefined
    const savedIds = new Set(saved.map((r) => r.detachment_id))
    const otherPosts = [
      ...savedOthers.map((r): PermanentOutPost =>
        ({ detachmentId: r.detachment_id, name: r.detachment_name, clientRate: r.client_subsidized, agencyRate: r.agency_subsidized })),
      ...[...(postsByEmp.get(e.id) ?? [])]
        .filter(([id]) => id !== detId && !savedIds.has(id))
        .map(([id, name]): PermanentOutPost => {
          const rate = allowByKey.get(`${id}:${e.id}`)
          return { detachmentId: id, name, clientRate: rate?.client ?? null, agencyRate: rate?.agency ?? null }
        }),
    ].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || (a.detachmentId ?? '').localeCompare(b.detachmentId ?? ''))
    const changedAt = dateOutByEmp.get(e.id)
    const historyDate = changedAt ? null : latestClosedEndDate(episodes)
    return {
      id: e.id,
      fullName: e.full_name ?? null,
      guardCode: e.guard_code ?? null,
      previousGuardCodes: e.previous_guard_codes ?? [],
      status: e.status,
      position: (last ? last.position : primary?.position) ?? e.position ?? null,
      lastDetachmentId: detId,
      lastDetachmentName: detName,
      clientRate: last ? last.client_subsidized : (allow?.client ?? null),
      agencyRate: last ? last.agency_subsidized : (allow?.agency ?? null),
      otherPosts,
      dateOut: changedAt ? phtDateOf(changedAt) : historyDate,
      dateOutSource: changedAt ? 'status_change' : historyDate ? 'employment_history' : null,
    }
  })
}

/** "₱2,500 client / ₱1,000 agency", or "no rate saved". */
export function formatPostRate(post: Pick<PermanentOutPost, 'clientRate' | 'agencyRate'>): string {
  const parts = ([['client', post.clientRate], ['agency', post.agencyRate]] as const).flatMap(([who, stored]) => {
    const amount = formatAllowance(stored)
    return amount === '—' ? [] : [`${amount} ${who}`]
  })
  return parts.length ? parts.join(' / ') : 'no rate saved'
}

function compareByName(a: PermanentOutRow, b: PermanentOutRow): number {
  return (a.fullName ?? '').localeCompare(b.fullName ?? '') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/** Latest date out first; people with no date go last; ties by name, then id. */
function compareByDateOut(a: PermanentOutRow, b: PermanentOutRow): number {
  const x = a.dateOut ?? ''
  const y = b.dateOut ?? ''
  return (x < y ? 1 : x > y ? -1 : 0) || compareByName(a, b)
}

export type PermanentOutQuery = {
  q: string
  /** '' = every permanent-out status. */
  status: string
  sort: 'newest' | 'name'
}

/** The URL params, as the tab and the export both read them. An unknown status or sort is ignored. */
export function parsePermanentOutQuery(params: { q?: unknown; status?: unknown; sort?: unknown }): PermanentOutQuery {
  const status = typeof params.status === 'string' && isPermanentOutStatus(params.status) ? params.status : ''
  return {
    q: typeof params.q === 'string' ? params.q.trim() : '',
    status,
    sort: params.sort === 'name' ? 'name' : 'newest',
  }
}

export function filterAndSortPermanentOut(rows: PermanentOutRow[], query: PermanentOutQuery): PermanentOutRow[] {
  const needle = query.q.toLowerCase()
  return rows
    .filter((r) => !query.status || r.status === query.status)
    .filter((r) => !needle || [r.fullName, r.guardCode, ...r.previousGuardCodes, r.lastDetachmentName, ...r.otherPosts.map((p) => p.name)]
      .some((v) => v?.toLowerCase().includes(needle)))
    .sort(query.sort === 'name' ? compareByName : compareByDateOut)
}

/** One page of the rows, with the requested page clamped to the real total (a stale or hand-edited ?page=). */
export function pagePermanentOut(rows: PermanentOutRow[], page: number) {
  const pages = Math.max(1, Math.ceil(rows.length / PERMANENT_OUT_PAGE_SIZE))
  const safePage = Math.min(Math.max(1, Math.floor(page) || 1), pages)
  return { pages, safePage, rows: rows.slice((safePage - 1) * PERMANENT_OUT_PAGE_SIZE, safePage * PERMANENT_OUT_PAGE_SIZE) }
}
