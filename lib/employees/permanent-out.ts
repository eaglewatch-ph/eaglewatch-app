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
// normally empty by then too, so the fallbacks below recover what survives:
// detachment = assignment, else the latest
// allowance record, else employees.detachment_id, else the last closed episode;
// position = assignment, else employees.position.
//
// The whole cohort is read (it is small and grows slowly), because sorting and
// filtering need every person. EVERY failed read throws: a swallowed one would
// show blank cells ("none received") or a short list as if it were complete.

import { positionRank } from '@/lib/allowance/types'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { pickLastClosedDetachment } from '@/lib/episodes/effective-detachment'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export const PERMANENT_OUT_PAGE_SIZE = 50

export type PermanentOutRow = {
  id: string
  fullName: string | null
  guardCode: string | null
  status: string
  position: string | null
  lastDetachmentId: string | null
  lastDetachmentName: string | null
  /** Assignment rows beyond the first. */
  extraAssignments: number
  /** Latest saved rate at the last detachment, as stored. */
  clientRate: string | null
  agencyRate: string | null
  /** changed_at of the latest permanent-out status row. */
  dateOut: string | null
}

export async function loadPermanentOut(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
): Promise<PermanentOutRow[]> {
  // Base: every permanent-out supervisor/SA (guarantees people with no assignment).
  const employees = await fetchAllRows<any>(() => // eslint-disable-line @typescript-eslint/no-explicit-any
    supabase
      .from('employees')
      .select('id, full_name, guard_code, status, position, detachment_id, detachments!detachment_id(name)')
      .in('employee_type', ['supervisor', 'sa'])
      .in('status', [...EMPLOYEE_INACTIVE_STATUSES]))
  const empIds = employees.map((e) => e.id as string)

  // Chunked by employee_id (the record grows unbounded); per-employee rows stay within one chunk so the ordering-dependent
  // dedup below is unaffected. Unique `id` tiebreak is appended after the orders below.
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const [dsRows, allowanceRows, auditRows, episodeRows] = await Promise.all([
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
  ])

  // Primary assignment per employee = highest rank (lowest positionRank number).
  type Primary = { position: string | null; detachment_id: string | null; detachment_name: string | null }
  const primaryByEmp = new Map<string, Primary>()
  const assignCountByEmp = new Map<string, number>()
  for (const r of dsRows) {
    assignCountByEmp.set(r.employee_id, (assignCountByEmp.get(r.employee_id) ?? 0) + 1)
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

  return employees.map((e) => {
    const primary = primaryByEmp.get(e.id)
    const latestAllow = latestAllowDetByEmp.get(e.id)
    const episode = pickLastClosedDetachment(episodesByEmp.get(e.id) ?? [])
    const detId: string | null = primary?.detachment_id ?? latestAllow?.id ?? e.detachment_id ?? episode?.detachment_id ?? null
    const detName: string | null = primary?.detachment_id ? primary.detachment_name
      : latestAllow ? latestAllow.name
      : e.detachment_id ? (e.detachments?.name ?? null)
      : (episode?.detachments?.name ?? null)
    const allow = detId ? allowByKey.get(`${detId}:${e.id}`) : undefined
    return {
      id: e.id,
      fullName: e.full_name ?? null,
      guardCode: e.guard_code ?? null,
      status: e.status,
      position: primary?.position ?? e.position ?? null,
      lastDetachmentId: detId,
      lastDetachmentName: detName,
      extraAssignments: Math.max(0, (assignCountByEmp.get(e.id) ?? 0) - 1),
      clientRate: allow?.client ?? null,
      agencyRate: allow?.agency ?? null,
      dateOut: dateOutByEmp.get(e.id) ?? null,
    }
  })
}

function compareByName(a: PermanentOutRow, b: PermanentOutRow): number {
  return (a.fullName ?? '').localeCompare(b.fullName ?? '') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

export function sortPermanentOut(rows: PermanentOutRow[]): PermanentOutRow[] {
  return [...rows].sort(compareByName)
}

/** One page of the rows, with the requested page clamped to the real total (a stale or hand-edited ?page=). */
export function pagePermanentOut(rows: PermanentOutRow[], page: number) {
  const pages = Math.max(1, Math.ceil(rows.length / PERMANENT_OUT_PAGE_SIZE))
  const safePage = Math.min(Math.max(1, Math.floor(page) || 1), pages)
  return { pages, safePage, rows: rows.slice((safePage - 1) * PERMANENT_OUT_PAGE_SIZE, safePage * PERMANENT_OUT_PAGE_SIZE) }
}
