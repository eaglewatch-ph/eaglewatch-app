// Aggregate reader for the Allowance Review report page. Loads every detachment served on `asOf` (active stores, plus stores that
// auto-closed on or after that date and were not in a closed period of a reopened store), then — through the shared pool-scope
// loader (chunked + paged + error-checked) — the supervisors, IDOFs and stored allowance rows of those detachments AND their pool
// members, and runs scope.compute per (detachment, supervisor) pair: the SAME single path the per-detachment Supervisors tab uses
// (plan E2: a main's supervisors are judged on the whole pool). A failed or short read throws; HR never computes a partial pool.

import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { isServedOn, loadClosedPeriods, servedOrFilter } from '@/lib/detachments/served-on'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadActiveTiers } from './tiers'
import { loadSupportRates } from './support-rates-server'
import { loadPoolScope } from './pool-scope-loader'
import { allowanceKey, attributedAmounts, blankAllowance, type RowPoolInfo } from './pool-scope'
import type {
  ComputedAllowance,
  DetachmentHeadcount,
  Position,
  Shift,
  TierRow,
} from './types'

export interface ReviewRow extends ComputedAllowance {
  detachment_id: string
  detachment_name: string
  client_id: string | null
  client_name: string | null
  city: string | null
  area: string | null
  employee_id: string
  full_name: string
  guard_code: string | null
  position: Position
  shift: Shift
  client_subsidized: string | null
  agency_subsidized: string | null
  count_override: number | null
  standard_override: string | null
  start_date: string | null
  /** Pool context (plan E2). null/absent = plain own-detachment row. */
  pool?: RowPoolInfo | null
  /** The detachment group this row's detachment belongs to: the main's id for a pooled main or sub, else its own id. Taken from
   *  pool membership, NOT from `pool` (which is null for every position the pool doesn't pay, e.g. a Supervisor Reliever). */
  pool_key: string
  /** What is recorded on THIS row (client + agency); equals total_actual except on pooled rows. */
  own_total_actual?: number | null
  /** Roll-up attribution for pooled rows only (E-R4): the pooled actual sits on the MAIN row, a counted-on-main sub row attributes nothing. */
  attributed_client?: number | null
  attributed_agency?: number | null
}

export interface AllowanceReviewResult {
  rows: ReviewRow[]
  // Per-detachment headcount, indexed by detachment_id. Needed to feed the
  // math drawer (which is per-detachment scoped) on row click.
  headcountByDet: Map<string, DetachmentHeadcount>
  tiers: TierRow[]
  // For client filter dropdown
  clients: { id: string; name: string }[]
  // For city filter (autocomplete) — deduped, sorted
  cities: string[]
}

export async function getAllowanceReview(asOf: string): Promise<AllowanceReviewResult> {
  const supabase = await createClient()

  type DetRow = {
    id: string
    name: string
    client_id: string | null
    city: string | null
    area: string | null
    status: string
    end_date: string | null
    clients: { name: string | null } | null
  }
  // Every read is paged AND error-checked (fetchAllRows throws): HR must never compute a partial pool (E-R2).
  // Date-aware at `asOf`: a store that has since auto-closed is still reviewed for the dates it was served. servedOrFilter is the
  // coarse DB filter; isServedOn over the store's closed periods is the exact one.
  const detachmentsRaw = await fetchAllRows<DetRow>(() =>
    (supabase as any)
      // pii-read: open-columns — the filter is built from status, end date and other open columns
      .from('detachments')
      .select('id, name, client_id, city, area, status, end_date, clients(name)')
      .or(servedOrFilter(asOf)),
  )
  const closures = await loadClosedPeriods(supabase, detachmentsRaw.filter((d) => d.status === 'terminated').map((d) => d.id))
  const detachments = detachmentsRaw
    .filter((d) => isServedOn(d, asOf, closures))
    .sort((x, y) => x.name.localeCompare(y.name))
  const [loaded, clientsData, profileStartData, tiers, supportRates] = await Promise.all([
    // IDOFs, supervisors and effective-at-asOf allowance rows for every detachment AND its pool members — chunked + paged.
    // Pool membership is TODAY's topology even for a historical asOf (E-U1).
    loadPoolScope(supabase, detachments.map((d) => d.id), asOf, { topologyDate: getRequestTodayPHT() }),
    fetchAllRows<{ id: string; name: string }>(() => (supabase as any).from('clients').select('id, name').order('name')),
    // Per-person Start Date (supervisor_profiles.start_date) for the report + CSV.
    fetchAllRows<{ employee_id: string; start_date: string | null }>(() => (supabase as any).from('supervisor_profiles').select('employee_id, start_date'), 1000, { tiebreak: ['employee_id'] }),
    loadActiveTiers(asOf),
    loadSupportRates(),
  ])

  // Per-person Start Date map (supervisor_profiles.start_date).
  const startDateByEmp = new Map<string, string | null>()
  for (const p of profileStartData) {
    startDateByEmp.set(p.employee_id, p.start_date ?? null)
  }

  const scope = loaded.scope
  const headcountByDet = new Map<string, DetachmentHeadcount>()
  const rows: ReviewRow[] = []

  for (const det of detachments) {
    const detSups = loaded.supervisorRows.get(det.id) ?? []   // permanent-out people already removed by the loader
    if (detSups.length === 0) continue  // skip detachments with no supervisors

    headcountByDet.set(det.id, scope.ownHeadcount(det.id))   // OWN figure; a pooled row carries its pool in `row.pool`
    const hs = scope.headcountScope(det.id)
    const poolKey = hs.kind === 'pool-sub' ? hs.mainId : det.id

    for (const sup of detSups) {
      const stored = loaded.storedByKey.get(allowanceKey(det.id, sup.employee_id)) ?? blankAllowance(det.id, sup.employee_id)
      const computed = scope.compute({
        detachmentId: det.id,
        self: { employee_id: sup.employee_id, position: sup.position, shift: sup.shift },
        tiers,
        supportRates,
      })
      const att = attributedAmounts(computed)
      rows.push({
        detachment_id: det.id,
        detachment_name: det.name,
        pool_key: poolKey,
        client_id: det.client_id,
        client_name: det.clients?.name ?? null,
        city: det.city,
        area: det.area,
        employee_id: sup.employee_id,
        full_name: sup.full_name ?? '—',
        guard_code: sup.guard_code,
        position: sup.position,
        shift: sup.shift,
        client_subsidized: stored.client_subsidized,
        agency_subsidized: stored.agency_subsidized,
        count_override: stored.count_override,
        standard_override: stored.standard_override,
        start_date: startDateByEmp.get(sup.employee_id) ?? null,
        ...computed,
        // Only pooled rows carry attribution; plain rows keep the legacy roll-up path.
        ...(att ? { attributed_client: att.client, attributed_agency: att.agency } : {}),
      })
    }
  }

  // Build filter dropdown sources from the loaded data.
  const cities = Array.from(
    new Set(detachments.map((d) => d.city).filter((c): c is string => !!c && c.trim().length > 0)),
  ).sort((a, b) => a.localeCompare(b))
  const clients = clientsData.filter((c) => !!c.id && !!c.name)

  return { rows, headcountByDet, tiers, clients, cities }
}
