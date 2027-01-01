// Today's people of N detachments, as a promotion order reads them (server). Every read throws when it does not answer: a
// short answer would print a wrong sheet.
import 'server-only'
import { loadPoolScope } from '@/lib/allowance/pool-scope-loader'
import { allowanceKey, ownTotalActual } from '@/lib/allowance/pool-scope'
import { readSupportRates } from '@/lib/allowance/support-rates-server'
import { loadActiveTiers } from '@/lib/allowance/tiers'
import { POSITION_ORDER, positionRank, type Position, type Shift } from '@/lib/allowance/types'
import { addDaysPHT, dayOfWeekPHT } from '@/lib/datetime/pht'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { IdofEntry } from '@/types/master-lists'
import { canonicalAmount } from './amount'
import { siteCommander } from './commander'
import { isOrderEligible } from './eligibility'
import { formatDetachmentLocation, formatRosterName, getPromotionOrderPosition } from './format-pure'
import type { CanonicalAmount, FactLine, FactSite } from './types'

export interface OrderFacts {
  sites: FactSite[]
  /** The standard amount for the person's highest position among these sites (then the first), on the headcount of `asOf`. */
  standardFor(orderSiteIds: string[], employeeId: string, asOf: string): CanonicalAmount
  /** The headcount day to compare an order made on `madeOn` on, for the same assignment standardFor reads. */
  comparisonDayFor(orderSiteIds: string[], employeeId: string, madeOn: string): string
}

const DAY_KEYS = (['ds', 'ns'] as const).map((shift) => ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => `${d}_${shift}_count`))

/** Today, unless a permanent headcount line of the pool differs between weekdays: then the latest day up to today with the
 *  weekday of the day the order was made, so that a weekend's headcount does not read as a change. */
export function comparisonDay(poolIdofs: readonly IdofEntry[], madeOn: string, today: string): string {
  const weekAgo = addDaysPHT(today, -6)
  const differs = poolIdofs.some((line) => {
    if (line.post_type !== 'permanent') return false
    if ((line.start_date && line.start_date > today) || (line.end_date && line.end_date < weekAgo)) return false
    const row = line as unknown as Record<string, number | null>
    return DAY_KEYS.some((keys) => new Set(keys.map((k) => Number(row[k] ?? 0))).size > 1)
  })
  return differs ? addDaysPHT(today, -((dayOfWeekPHT(today) - dayOfWeekPHT(madeOn) + 7) % 7)) : today
}

type DetRow = {
  id: string; name: string; status: string; area: string | null
  address_1: string | null; address_2: string | null; city: string | null
  clients: { name: string | null } | null
}
type SupRow = {
  detachment_id: string; employee_id: string; position: string | null; shift: Shift; promotion_order_label: string | null
  employees: { full_name: string | null; first_name: string | null; last_name: string | null; status: string | null; is_placeholder: boolean | null } | null
}

const DET_COLUMNS = 'id, name, status, area, address_1, address_2, city, clients(name)'
const SUP_COLUMNS = 'id, detachment_id, employee_id, position, shift, promotion_order_label, '
  + 'employees!inner(full_name, first_name, last_name, status, is_placeholder)'

const isActive = (status: string) => (DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(status)

/**
 * `siteIds`: those detachments in the order given, each one even when nobody on it goes on an order (a closed one has no
 * lines). 'all': every active detachment with at least one such person, by name.
 */
export async function loadOrderFacts(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Supabase client boundary
  supabase: any,
  siteIds: string[] | 'all',
  today: string,
): Promise<OrderFacts> {
  const ids = siteIds === 'all' ? null : [...new Set(siteIds)]
  const dets = ids
    ? await selectAllInChunks<DetRow>(ids, (chunk) => supabase.from('detachments').select(DET_COLUMNS).in('id', chunk))
    : await fetchAllRows<DetRow>(() => supabase.from('detachments').select(DET_COLUMNS).in('status', [...DETACHMENT_ACTIVE_STATUSES]))
  if (ids) {
    if (dets.length !== ids.length) throw new Error('A detachment of the order was not found.')
    dets.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
  } else {
    dets.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  }

  const activeIds = dets.filter((d) => isActive(d.status)).map((d) => d.id)
  const assigned = await selectAllInChunks<SupRow>(activeIds, (chunk) =>
    supabase.from('detachment_supervisors').select(SUP_COLUMNS).in('detachment_id', chunk))
  const present = assigned.filter((r) => !isPermanentOutStatus(r.employees?.status))
  const eligible = present.filter((r) => isOrderEligible({ position: r.position, status: r.employees?.status }))
  const staffed = new Set(eligible.map((r) => r.detachment_id))
  const listed = ids ? dets : dets.filter((d) => staffed.has(d.id))
  const listedActive = listed.filter((d) => isActive(d.status)).map((d) => d.id)
  const employeeIds = [...new Set(eligible.map((r) => r.employee_id))]

  const [pooled, tiers, supportRates, profiles, periods] = await Promise.all([
    loadPoolScope(supabase, listedActive, today, { stored: 'effective', topologyDate: today }),
    loadActiveTiers(today),
    readSupportRates(),
    selectAllInChunks<{ employee_id: string; start_date: string | null }>(employeeIds, (chunk) =>
      supabase.from('supervisor_profiles').select('employee_id, start_date').in('employee_id', chunk), { tiebreak: 'employee_id' }),
    selectAllInChunks<{ employee_id: string; detachment_id: string; started_on: string | null }>(listedActive, (chunk) =>
      supabase.from('supervisor_position_history').select('id, employee_id, detachment_id, started_on')
        .is('ended_on', null).in('detachment_id', chunk)),
  ])
  if (supportRates === null) throw new Error('Could not load the support role rates.')
  // No rate table in force would print every standard as a dash.
  if (tiers.length === 0) throw new Error('Could not load the allowance rates.')

  const supervisorSince = new Map(profiles.map((p) => [p.employee_id, p.start_date]))
  const positionSince = new Map(periods.map((p) => [allowanceKey(p.detachment_id, p.employee_id), p.started_on]))

  const toLine = (r: SupRow): FactLine => {
    const key = allowanceKey(r.detachment_id, r.employee_id)
    const stored = pooled.storedByKey.get(key)
    // The pool was loaded whole, so the main's row is here also when only the sub was asked for.
    const role = pooled.scope.rowRole(r.detachment_id, r.employee_id)
    const onMain = role.kind === 'counted-on-main' ? pooled.storedByKey.get(allowanceKey(role.pool.mainId, r.employee_id)) : undefined
    return {
      detachmentId: r.detachment_id,
      employeeId: r.employee_id,
      name: formatRosterName(r.employees ?? {}) || '—',
      position: r.position as Position,
      shift: r.shift,
      label: r.promotion_order_label?.trim() || getPromotionOrderPosition(r.position),
      supervisorSince: supervisorSince.get(r.employee_id) ?? null,
      positionSince: positionSince.get(key) ?? null,
      client: canonicalAmount(stored?.client_subsidized),
      agency: canonicalAmount(stored?.agency_subsidized),
      recorded: stored ? canonicalAmount(ownTotalActual(stored)) : null,
      mainRecorded: onMain ? canonicalAmount(ownTotalActual(onMain)) : null,
      isPlaceholder: r.employees?.is_placeholder === true,
    }
  }

  const sites = listed.map((d): FactSite => {
    const lines = eligible.filter((r) => r.detachment_id === d.id).map(toLine)
      .sort((a, b) => positionRank(a.position) - positionRank(b.position) || a.name.localeCompare(b.name) || a.employeeId.localeCompare(b.employeeId))
    const scope = isActive(d.status) ? pooled.scope.headcountScope(d.id) : null
    return {
      id: d.id,
      name: d.name,
      location: formatDetachmentLocation([d.address_1, d.address_2, d.city]),
      status: d.status,
      clientName: d.clients?.name ?? null,
      area: d.area,
      mainId: scope?.kind === 'pool-sub' ? scope.mainId : null,
      lines,
      unknownPosition: present
        .filter((r) => r.detachment_id === d.id && !(POSITION_ORDER as readonly string[]).includes(r.position ?? ''))
        .map((r) => ({ employeeId: r.employee_id, name: formatRosterName(r.employees ?? {}) || '—', position: r.position })),
      commander: siteCommander(lines),
    }
  })

  /** Highest position first, then the order's own site order. */
  const assignment = (orderSiteIds: string[], employeeId: string): FactLine | undefined =>
    orderSiteIds
      .flatMap((id) => sites.find((s) => s.id === id)?.lines.filter((l) => l.employeeId === employeeId) ?? [])
      .sort((a, b) => positionRank(a.position) - positionRank(b.position))[0]

  return {
    sites,
    standardFor(orderSiteIds, employeeId, asOf) {
      const line = assignment(orderSiteIds, employeeId)
      if (!line) return null
      const { result } = pooled.scopeAt(asOf).computeAnchored({
        detachmentId: line.detachmentId,
        self: { employee_id: employeeId, position: line.position, shift: line.shift },
        tiers,
        supportRates,
      })
      return canonicalAmount(result.standard)
    },
    comparisonDayFor(orderSiteIds, employeeId, madeOn) {
      const line = assignment(orderSiteIds, employeeId)
      if (!line) return today
      let scope = pooled.scope.headcountScope(line.detachmentId)
      if (scope.kind === 'pool-sub') scope = pooled.scope.headcountScope(scope.mainId)
      const members = scope.kind === 'pool-main' ? scope.members.map((m) => m.id) : [line.detachmentId]
      return comparisonDay(members.flatMap((id) => pooled.idofsByDet.get(id) ?? []), madeOn, today)
    },
  }
}
