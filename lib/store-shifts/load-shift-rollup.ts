import { loadSlotPhones, withSlotPhones } from '@/lib/manpower/guard-phones'
import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { buildSaRefsMap } from '@/lib/mcdo-stores/sa-name'
import { computeShiftCount, type ShiftCountInput, type ShiftSummary, type StoreShiftRow } from './shift-count'
import {
  computeManpowerRollup,
  type DetachmentRollupInput,
  type GuardSlot,
  type StoreRollup,
  type DqItem,
  type ManpowerAgg,
} from './manpower-rollup'
import type { ClientShiftConfig } from './clients'
import type { IdofEntry } from '@/types/master-lists'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { buildAuthView, type AuthAsOfView } from './auth-view'
import { selectAuthCohort, type ClosurePeriod } from './auth-cohort'
import { pointFromDbRow, TREND_SELECT, type TrendPoint } from './trend-series'
import { isLiveDetachment } from '@/lib/detachments/pools'

/** The main a store is linked to, as embedded with its row (`parent:detachments!parent_detachment_id(...)`). */
export type ParentEmbed = { reliever_ratio: string | null; status: string; end_date: string | null } | null

/**
 * The roll-up input for one store row. A sub-detachment's stores use the MAIN's reliever ratio (spec §5.5, store-shifts
 * row) — but only while the main is LIVE (not terminated, end date null or today-or-later in PHT, the same test the pool
 * resolver uses): a sub under a non-live main is its own pool and keeps its own ratio. The value stays a ratio string, so
 * the roll-up's reliever figures stay fractional (no flooring here).
 */
export function toRollupInput<T extends { reliever_ratio: string | null; parent?: ParentEmbed }>(row: T, today: string): T {
  const p = row.parent
  if (!p || !isLiveDetachment(p, today)) return row
  return { ...row, reliever_ratio: p.reliever_ratio ?? row.reliever_ratio }
}

export interface ShiftRollup {
  clientName: string
  refDate: string
  rows: StoreShiftRow[]
  summary: ShiftSummary
  perStore: StoreRollup[]
  dq: DqItem[]
  /** TODAY — the live roster, windows and authorized figures (KPIs, staffing gap, DQ, store list, snapshots). */
  agg: ManpowerAgg
  /** The IDOF-authorized figures for the Dashboard's "authorized as of" date; equals today's when it is today. */
  auth: AuthAsOfView
  dayPosts: number
  nightPosts: number
  /** The guard-phone read failed: every guard's phone is unknown (not "none on file"), so the screens say so. */
  phonesUnavailable: boolean
}

/**
 * Shared loader for a client's shift-count rollup — used by the Stores tab
 * and the dashboard card so both read the exact same numbers. Caller passes an
 * authenticated Supabase server client (auth/scoping is the page's job) plus
 * the client config (MCDO_CONFIG / PS_CONFIG).
 *
 * `opts.authAsOf` (YYYY-MM-DD, already normalized by the caller: never in the future)
 * recomputes ONLY the IDOF-authorized figures for that date from the same fetched
 * ledger rows — into `auth`. Everything else (`rows`, `perStore`, `agg`, `dq`) stays
 * TODAY, so the snapshot cron and the live trend point are unaffected. Stores are the
 * non-terminated detachments as of today; a past `authAsOf` uses the stores open on that
 * date (spec §5). Any detachments / IDOF / slots / supervisors read error throws.
 */
export async function loadShiftRollup(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  config: ClientShiftConfig,
  opts?: { authAsOf?: string },
): Promise<ShiftRollup> {
  // PostgREST caps a response at 1,000 rows and the client now includes terminated stores, so page it. (area, name) is not
  // unique — fetchAllRows appends the `id` primary key as the final order key so the pages never overlap. A failed page
  // must never pass for a short list: it throws.
  type DetRow = DetachmentRollupInput & ShiftCountInput & { sa_name_raw: string | null; start_date: string | null; end_date: string | null; parent_detachment_id: string | null; parent: ParentEmbed }
  let detData: DetRow[]
  try {
    detData = await fetchAllRows<DetRow>(
      // The franchise owner is read by the server; every caller passes its own screen, route or cron gate first.
      () => createAdminClient()
        .from('detachments')
        .select('id, name, city, area, status, ds_count, ns_count, start_date, end_date, franchise_owner, reliever_ratio, parent_detachment_id, parent:detachments!parent_detachment_id(reliever_ratio, status, end_date), sa_name_raw, shift_cutoff_time, ddo_shift_hours, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, clients!inner(name)')
        .eq('clients.name', config.clientName)
        .order('area', { ascending: true, nullsFirst: false })
        .order('name', { ascending: true }),
      1000,
      { tiebreak: 'id' },
    )
  } catch (e) {
    throw new Error(`[${config.clientName}] detachments read failed: ${(e as { message?: string } | null)?.message ?? String(e)}`)
  }

  // Every detachment of the client, terminated included (a past as-of view needs the stores that were open then);
  // everything that is "today" — rows, perStore, agg, dq, slots, supervisors — keeps to the non-terminated ones.
  const refDate = getRequestTodayPHT()
  const allDets = detData.map((d) => toRollupInput(d, refDate))
  const todayDets = allDets.filter((d) => d.status !== 'terminated')
  const todayIds = todayDets.map((d) => d.id)

  // selectAllInChunks pages each chunk and THROWS on error — a short read must never pass for a quiet one.
  // Every tiebreak below is the table's own `id` primary key (verified against supabase/migrations).
  // Guard phones are closed to column SELECT (migration F2): the slot names come from the table, the phones from the gated
  // RPC (it admits the session SA/admin and the service-role cron). A failed phone read degrades to null phones (logged once).
  const [idofRows, slotNames, slotPhoneLoad, supRows] = await Promise.all([
    selectAllInChunks<IdofEntry>(allDets.map((d) => d.id), (chunk) =>
      supabase.from('idof_entries').select('*').in('detachment_id', chunk), { tiebreak: 'id' }),
    selectAllInChunks<Omit<GuardSlot, 'guard_phone'>>(todayIds, (chunk) =>
      supabase.from('branch_guard_slots')
        .select('detachment_id, slot_number, guard_name, employee_id')
        .in('detachment_id', chunk), { tiebreak: 'id' }),
    loadSlotPhones(supabase, todayIds),
    selectAllInChunks<{ detachment_id: string; employee_id: string | null; employees: { full_name: string | null } | null }>(todayIds, (chunk) =>
      supabase.from('detachment_supervisors')
        .select('detachment_id, employee_id, employees!detachment_supervisors_employee_id_fkey(full_name)')
        .in('detachment_id', chunk), { tiebreak: 'id' }),
  ])

  const slotRows = withSlotPhones(slotNames, slotPhoneLoad.phones) as GuardSlot[]
  const idofsByDet = new Map<string, IdofEntry[]>()
  for (const e of idofRows) {
    const key = (e as unknown as { detachment_id: string }).detachment_id
    if (!idofsByDet.has(key)) idofsByDet.set(key, [])
    idofsByDet.get(key)!.push(e)
  }
  const slotsByDet = new Map<string, GuardSlot[]>()
  for (const s of slotRows) {
    if (!slotsByDet.has(s.detachment_id)) slotsByDet.set(s.detachment_id, [])
    slotsByDet.get(s.detachment_id)!.push(s)
  }

  // SA refs per detachment: supervisor rows (joined employee name + id) first,
  // denormalized detachments.sa_name_raw as the fallback (same resolution the
  // ROG Chart uses via resolveDerivedForDetachments). Array form — a name is
  // "Last, First M.", so a comma-joined string can't be split per person.
  const rawByDet = new Map<string, string | null>(todayDets.map((d) => [d.id, d.sa_name_raw]))
  const saByDet = buildSaRefsMap(
    supRows.map((s) => ({ detachment_id: s.detachment_id, employee_id: s.employee_id, full_name: s.employees?.full_name ?? null })),
    rawByDet,
  )

  const { rows, summary } = computeShiftCount(todayDets, config, idofsByDet, refDate)
  const today = computeManpowerRollup(todayDets, idofsByDet, slotsByDet, refDate, config, saByDet)
  const { perStore, dq, agg } = today
  const authAsOf = opts?.authAsOf
  let auth: AuthAsOfView
  if (!authAsOf || authAsOf === refDate) {
    auth = buildAuthView({ rollup: today, idofsByDet, asOf: refDate, isToday: true })
  } else {
    // The stores open on that date (closed-since included, undated closures counted) — spec §5.
    // Closed stores have no slot / supervisor entries; only the roster side reads those, never the authorized figures.
    // Recorded closed periods (a store reactivated as "reopened on <date>") — read only here: today ignores them.
    // selectAllInChunks pages every chunk and throws on error, so a failed read surfaces like the loader's other reads.
    const closureRows = await selectAllInChunks<{ id: number; detachment_id: string } & ClosurePeriod>(
      allDets.map((d) => d.id),
      (chunk) => supabase.from('detachment_closures').select('id, detachment_id, closed_from, closed_to').in('detachment_id', chunk),
      { tiebreak: 'id' },
    )
    const closuresByDet = new Map<string, ClosurePeriod[]>()
    for (const c of closureRows) {
      if (!closuresByDet.has(c.detachment_id)) closuresByDet.set(c.detachment_id, [])
      closuresByDet.get(c.detachment_id)!.push({ closed_from: c.closed_from, closed_to: c.closed_to })
    }
    const cohort = selectAuthCohort(allDets, authAsOf, refDate, idofsByDet, closuresByDet)
    const asOfRollup = computeManpowerRollup(cohort.stores, idofsByDet, slotsByDet, authAsOf, config, saByDet, { includeTerminated: true })
    auth = buildAuthView({ rollup: asOfRollup, idofsByDet, asOf: authAsOf, isToday: false, closedOnById: cohort.closedOnById, undatedClosed: cohort.undatedClosed, closedPeriod: cohort.closedPeriod })
  }

  return {
    clientName: config.clientName,
    refDate,
    rows,
    summary,
    perStore,
    dq,
    agg,
    auth,
    dayPosts: rows.filter((r) => r.shift === 'day').length,
    nightPosts: rows.filter((r) => r.shift === 'night').length,
    phonesUnavailable: slotPhoneLoad.failed,
  }
}

/**
 * Daily snapshots for a client between `from` and `to` (inclusive, YYYY-MM-DD),
 * chronological. `regions: 'combined'` → one point per date (the admin-home
 * sparklines); `'all'` → every region (the Dashboard's region switch).
 * Paged through fetchAllRows with a UNIQUE order (snapshot_date, region) under
 * the client_name filter — 5 regions × 365 days already passes 1,000 rows.
 */
export async function loadShiftTrend(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  config: ClientShiftConfig,
  opts: { from: string; to: string; regions: 'all' | 'combined' },
): Promise<TrendPoint[]> {
  const rows = await fetchAllRows<Record<string, unknown>>(() => {
    let q = supabase
      .from('mcdo_shift_snapshots') // multi-client table despite the name — keyed by client_name
      .select(TREND_SELECT)
      .eq('client_name', config.clientName)
      .gte('snapshot_date', opts.from)
      .lte('snapshot_date', opts.to)
    if (opts.regions === 'combined') q = q.eq('region', 'Combined')
    return q
  }, 1000, { tiebreak: ['snapshot_date', 'region'] })
  return rows
    .map(pointFromDbRow)
    .sort((a, b) => (a.date === b.date ? a.region.localeCompare(b.region) : a.date.localeCompare(b.date)))
}

/** The client's first Combined snapshot date — independent of any selected range. */
export async function loadEarliestSnapshotDate(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  config: ClientShiftConfig,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('mcdo_shift_snapshots')
    .select('snapshot_date')
    .eq('client_name', config.clientName)
    .eq('region', 'Combined')
    .order('snapshot_date', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`[${config.clientName}] earliest snapshot read failed: ${error.message ?? String(error)}`)
  return data?.snapshot_date ? String(data.snapshot_date) : null
}
