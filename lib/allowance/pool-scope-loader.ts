// lib/allowance/pool-scope-loader.ts
// Server loader for the allowance surfaces: resolves the pool(s) once, then reads IDOFs, supervisors and stored allowance rows for
// EVERY member, always through selectAllInChunks (chunked .in() + every page, throws on any error — a short pool would silently
// change money). Runs under the CALLER's Supabase client (viewer RLS for the portal; never the service role).
// Under a non-admin viewer the stored allowance rows returned are only the viewer's own (the table's read rule), so the calculation
// must look stored rows up by the person's own id only, never by another supervisor's.
// Pool MEMBERSHIP uses CURRENT topology (lib/detachments/pools.ts): historical callers pass topologyDate = today (E-U1).
import 'server-only'
import { resolvePools } from '@/lib/detachments/pools'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import type { IdofEntry } from '@/types/master-lists'
import { allowanceKey, createPoolScope, type PoolScope } from './pool-scope'
import type { AllowanceRow, Position, Shift, SupervisorAssignment } from './types'

export const IDOF_HEADCOUNT_COLUMNS =
  'detachment_id, post_type, start_date, end_date, request_type, ' +
  'mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, sun_ds_count, ' +
  'mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count, sun_ns_count'
// id / effective_from / updated_at are read ONLY to choose the winner among duplicate rows of one (det, emp) pair (E-R6 recheck).
const ALLOWANCE_COLUMNS =
  'id, detachment_id, employee_id, client_subsidized, agency_subsidized, count_override, standard_override, effective_from, updated_at'

export interface LoadPoolScopeOptions {
  /** 'effective' (default): the allowance row effective at asOf. 'all': every stored row, no date filter — the LEGACY read of
   *  the HR roster and promotion orders (E-R6): NO effective-date filtering. Both modes reduce several rows of one (det, emp) pair to
   *  ONE winner: latest effective_from, then latest updated_at, then greatest id (decided after every page is loaded). */
  stored?: 'effective' | 'all'
  /** Date at which pool MEMBERSHIP (live vs ended subs) is judged. REQUIRED (E-U1): pools model TODAY's links, so a caller
   *  with a historical asOf must pass today's date, and a caller that forgets must fail to compile rather than silently
   *  get historical topology. Pass asOf only when asOf IS the date the topology should be judged at (e.g. today). */
  topologyDate: string
}
export interface PoolSupervisorRow extends SupervisorAssignment { detachment_id: string; full_name: string | null; guard_code: string | null }
export interface LoadedPoolScope {
  scope: PoolScope
  supervisorRows: ReadonlyMap<string, readonly PoolSupervisorRow[]>
  storedByKey: ReadonlyMap<string, AllowanceRow>
  memberIds: string[]
  /** The same loaded rows judged on another headcount day. */
  scopeAt: (asOf: string) => PoolScope
  /** Every member's headcount lines. */
  idofsByDet: ReadonlyMap<string, readonly IdofEntry[]>
}
type AllowanceDbRow = AllowanceRow & { id: string; effective_from: string | null; updated_at: string | null }
type SupDbRow = {
  detachment_id: string; employee_id: string; position: Position; shift: Shift
  employees: { full_name: string | null; guard_code: string | null; status?: string | null } | null
}

/** Deterministic duplicate-row winner (E-R6 recheck ruling). Pagination order (id) never decides it: this runs on the COMPLETE row set. */
const isNewerStored = (a: AllowanceDbRow, b: AllowanceDbRow): boolean => {
  const cmp = (x: string | null, y: string | null) => ((x ?? '') === (y ?? '') ? 0 : (x ?? '') > (y ?? '') ? 1 : -1)
  return (cmp(a.effective_from, b.effective_from) || cmp(a.updated_at, b.updated_at) || cmp(a.id, b.id)) > 0
}
const pickStoredWinners = (rows: readonly AllowanceDbRow[]): Map<string, AllowanceRow> => {
  const best = new Map<string, AllowanceDbRow>()
  for (const r of rows) {
    const k = allowanceKey(r.detachment_id, r.employee_id)
    const cur = best.get(k)
    if (!cur || isNewerStored(r, cur)) best.set(k, r)
  }
  return best
}

const group = <T extends { detachment_id: string }>(rows: readonly T[]): Map<string, T[]> => {
  const m = new Map<string, T[]>()
  for (const r of rows) { const l = m.get(r.detachment_id); if (l) l.push(r); else m.set(r.detachment_id, [r]) }
  return m
}

export async function loadPoolScope(
  supabase: any, // Supabase client boundary (generated types lag the schema)
  detachmentIds: string[],
  asOf: string,
  opts: LoadPoolScopeOptions,
): Promise<LoadedPoolScope> {
  const ids = Array.from(new Set(detachmentIds))
  const empty = new Map<string, never>()
  if (ids.length === 0) {
    const scopeAt = (day: string) =>
      createPoolScope({ asOf: day, pools: empty, poolOf: empty, nameById: empty, idofsByDet: empty, supsByDet: empty, storedByKey: empty })
    return { scope: scopeAt(asOf), supervisorRows: empty, storedByKey: empty, memberIds: [], scopeAt, idofsByDet: empty }
  }
  const { pools, poolOf, rowsById } = await resolvePools(supabase, ids, opts.topologyDate)
  const members = new Set<string>(ids)
  for (const id of ids) {
    const mainId = poolOf.get(id)
    const pool = mainId === undefined ? undefined : pools.get(mainId)
    if (pool) for (const m of pool.memberIds) members.add(m)
  }
  const memberIds = [...members]

  const [supDb, idofDb, allowanceDb] = await Promise.all([
    selectAllInChunks<SupDbRow>(memberIds, (chunk) =>
      supabase.from('detachment_supervisors')
        .select('detachment_id, employee_id, position, shift, employees(full_name, guard_code, status)').in('detachment_id', chunk)),
    selectAllInChunks<IdofEntry>(memberIds, (chunk) =>
      supabase.from('idof_entries').select(IDOF_HEADCOUNT_COLUMNS).in('detachment_id', chunk)),
    selectAllInChunks<AllowanceDbRow>(memberIds, (chunk) => {
      const q = supabase.from('detachment_supervisor_allowance').select(ALLOWANCE_COLUMNS).in('detachment_id', chunk)
      // A (det, emp) pair has closed ranges + at most one active range: 'effective' picks the one covering asOf.
      return opts.stored === 'all' ? q : q.lte('effective_from', asOf).or(`effective_to.is.null,effective_to.gte.${asOf}`)
    }),
  ])

  // Permanent-out supervisors are hidden AND removed from sibling math (same rule the tab always applied).
  const supervisorRows = group(supDb
    .filter((s) => !isPermanentOutStatus(s.employees?.status))
    .map((s): PoolSupervisorRow => ({
      detachment_id: s.detachment_id, employee_id: s.employee_id, position: s.position, shift: s.shift,
      full_name: s.employees?.full_name ?? null, guard_code: s.employees?.guard_code ?? null,
    })))
  const supsByDet = new Map<string, SupervisorAssignment[]>(
    [...supervisorRows].map(([id, list]): [string, SupervisorAssignment[]] =>
      [id, list.map(({ employee_id, position, shift }) => ({ employee_id, position, shift }))]))
  const storedByKey = pickStoredWinners(allowanceDb)                          // ONE winner per (det, emp), after every page loaded

  const nameById = new Map([...rowsById].map(([id, r]): [string, string] => [id, r.name]))
  const idofsByDet = group(idofDb)
  const scopeAt = (day: string) => createPoolScope({ asOf: day, pools, poolOf, nameById, idofsByDet, supsByDet, storedByKey })
  return { scope: scopeAt(asOf), supervisorRows, storedByKey, memberIds, scopeAt, idofsByDet }
}
