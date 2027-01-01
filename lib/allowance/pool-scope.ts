// lib/allowance/pool-scope.ts
// The ONE place that picks which headcount, which sibling list and which recorded actual an allowance row is judged on
// when its detachment belongs to a main/sub pool (plan E2; owner 2026-10-14 "Pool for main's supervisors").
// Pure — no I/O. pool-scope-loader.ts feeds it for per-detachment surfaces; the structural test
// pool-scope-single-path.test.ts forbids other files from calling computeAllowanceRow. computeAllowanceRow stays the only
// formula: this file only chooses its inputs. Stored rows are WHATEVER the caller selected (effective-at-asOf, or the
// legacy "all rows" read of the HR roster / promotion order — E-R6): this file never filters them by date.
import { authorizedGdsForDate } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { IdofEntry } from '@/types/master-lists'
import type { Pool } from '@/lib/detachments/pools'
import { computeAllowanceRow } from './compute-pure'
import { parseAmount } from './format'
import type { SupportRates } from './support-rates'
import { ON_DAR_POSITIONS, positionRank } from './types'
import type { AllowanceRow, ComputedAllowance, DetachmentHeadcount, Position, SupervisorAssignment, TierRow } from './types'

export const TIER_PAID_POSITIONS: ReadonlySet<Position> = new Set<Position>([
  'Detachment Commander', 'Assistant Detachment Commander', 'Supervisor',
])

export const allowanceKey = (detachmentId: string, employeeId: string): string => `${detachmentId}:${employeeId}`

export function blankAllowance(detachmentId: string, employeeId: string): AllowanceRow {
  return { detachment_id: detachmentId, employee_id: employeeId, client_subsidized: null, agency_subsidized: null, count_override: null, standard_override: null }
}

const hasOverride = (r: AllowanceRow): boolean => r.count_override !== null || (r.standard_override ?? '') !== ''

/** client + agency like computeAllowanceRow's total: a blank side counts 0, both blank = null. */
export function ownTotalActual(s: Pick<AllowanceRow, 'client_subsidized' | 'agency_subsidized'>): number | null {
  const c = parseAmount(s.client_subsidized)
  const a = parseAmount(s.agency_subsidized)
  return c !== null || a !== null ? (c ?? 0) + (a ?? 0) : null
}

function sumAmounts(values: ReadonlyArray<string | null | undefined>): number | null {
  let total: number | null = null
  for (const v of values) {
    const n = parseAmount(v)
    if (n !== null) total = (total ?? 0) + n
  }
  return total
}
const asText = (n: number | null): string | null => (n === null ? null : String(n))

/** One member's figure — the repo's IDOF-headcount invariant (permanent lines, clamped at 0 per shift). */
export function memberHeadcount(idofs: readonly IdofEntry[], asOf: string): DetachmentHeadcount {
  const list = idofs as IdofEntry[]
  return { ds_count: authorizedGdsForDate(list, asOf, 'day', 'permanent'), ns_count: authorizedGdsForDate(list, asOf, 'night', 'permanent') }
}

export interface PoolMemberFigure { id: string; name: string; ds_count: number; ns_count: number }
export interface PoolIncludedActual { detachment_id: string; name: string; total_actual: number }
export type RowPoolInfo =
  | { kind: 'main-pooled'; subCount: number; members: PoolMemberFigure[]; pooled: DetachmentHeadcount; included: PoolIncludedActual[]
      included_total: number; actual_client: number | null; actual_agency: number | null }
  | { kind: 'counted-on-main'; mainId: string; mainName: string; own_total_actual: number | null }
  | { kind: 'sub-own-scope'; mainId: string; mainName: string; reason: 'no-main-row' | 'has-override' }
export type ScopedAllowance = ComputedAllowance & { own_total_actual: number | null; pool: RowPoolInfo | null }
export type HeadcountScope =
  | { kind: 'own' }
  | { kind: 'pool-main'; members: PoolMemberFigure[]; pooled: DetachmentHeadcount }
  | { kind: 'pool-sub'; mainId: string; mainName: string }
export type RowRole =
  | { kind: 'own' }
  | { kind: 'main-pooled'; pool: Pool; included: { detachmentId: string; stored: AllowanceRow }[] }
  | { kind: 'counted-on-main'; pool: Pool }
  | { kind: 'sub-own-scope'; pool: Pool; reason: 'no-main-row' | 'has-override' }

export interface PoolScopeInput {
  asOf: string
  pools: ReadonlyMap<string, Pool>
  poolOf: ReadonlyMap<string, string>
  nameById: ReadonlyMap<string, string>
  idofsByDet: ReadonlyMap<string, readonly IdofEntry[]>
  supsByDet: ReadonlyMap<string, readonly SupervisorAssignment[]>
  storedByKey: ReadonlyMap<string, AllowanceRow>
}
export interface ComputeScopedArgs { detachmentId: string; self: SupervisorAssignment; tiers: TierRow[]; supportRates?: SupportRates }
export interface PoolScope {
  ownHeadcount(detachmentId: string): DetachmentHeadcount
  headcountScope(detachmentId: string): HeadcountScope
  rowRole(detachmentId: string, employeeId: string): RowRole
  compute(args: ComputeScopedArgs): ScopedAllowance
  computeAnchored(args: ComputeScopedArgs): { detachmentId: string; result: ScopedAllowance }
  rosterAssignment(clusterDetIds: readonly string[], employeeId: string): { detachmentId: string; self: SupervisorAssignment } | null
}

/** Of two assignments of the same person, the one that should stand for them in a pool's sibling list (R2: a person is ONE
 *  distinct on-DAR supervisor across the whole pool, however many of its detachments they are assigned on).
 *  Rule: an on-DAR assignment beats an off-DAR one; then the higher-ranked position (positionRank, lower number) wins; on a full
 *  tie the FIRST seen stays, and pooledSiblings visits the main before its subs, so the MAIN's entry (including its shift) wins.
 *  Consequence: a Supervisor on DS at the main and NS at a sub counts once, as a DS sibling — he reduces other DS supervisors'
 *  Handled and never NS ones. */
function strongerEntry(a: SupervisorAssignment, b: SupervisorAssignment): boolean {
  const aOn = ON_DAR_POSITIONS.has(a.position)
  const bOn = ON_DAR_POSITIONS.has(b.position)
  if (aOn !== bOn) return aOn
  return positionRank(a.position) < positionRank(b.position)
}

export function createPoolScope(input: PoolScopeInput): PoolScope {
  const { asOf, pools, poolOf, nameById, idofsByDet, supsByDet, storedByKey } = input
  const nameOf = (id: string): string => nameById.get(id) ?? '—'
  const storedFor = (det: string, emp: string): AllowanceRow => storedByKey.get(allowanceKey(det, emp)) ?? blankAllowance(det, emp)

  const hcCache = new Map<string, DetachmentHeadcount>()
  const ownHeadcount = (id: string): DetachmentHeadcount => {
    let h = hcCache.get(id)
    if (!h) { h = memberHeadcount(idofsByDet.get(id) ?? [], asOf); hcCache.set(id, h) }
    return h
  }
  const pooledHeadcount = (memberIds: readonly string[]): DetachmentHeadcount => {
    let ds_count = 0
    let ns_count = 0
    for (const id of memberIds) { const h = ownHeadcount(id); ds_count += h.ds_count; ns_count += h.ns_count }
    return { ds_count, ns_count }
  }

  /** Only pools WITH live subs are special; everything else (unlinked, main whose subs ended, ended sub) is plain. */
  function placement(detachmentId: string): { role: 'main' | 'sub'; pool: Pool } | null {
    const mainId = poolOf.get(detachmentId)
    const pool = mainId === undefined ? undefined : pools.get(mainId)
    if (!pool || pool.subIds.length === 0) return null
    return { role: pool.mainId === detachmentId ? 'main' : 'sub', pool }
  }

  const memberFigures = (pool: Pool): PoolMemberFigure[] => {
    const fig = (id: string): PoolMemberFigure => ({ id, name: nameOf(id), ...ownHeadcount(id) })
    return [fig(pool.mainId), ...pool.subIds.map(fig).sort((a, b) => a.name.localeCompare(b.name))]
  }

  const siblingCache = new Map<string, SupervisorAssignment[]>()
  /** DISTINCT people across the whole pool (R2). Main is visited first, so a tie keeps the main's entry. */
  function pooledSiblings(pool: Pool): SupervisorAssignment[] {
    const hit = siblingCache.get(pool.mainId)
    if (hit) return hit
    const byEmp = new Map<string, SupervisorAssignment>()
    for (const memberId of pool.memberIds) {
      for (const s of supsByDet.get(memberId) ?? []) {
        const cur = byEmp.get(s.employee_id)
        if (!cur || strongerEntry(s, cur)) byEmp.set(s.employee_id, s)
      }
    }
    const out = [...byEmp.values()]
    siblingCache.set(pool.mainId, out)
    return out
  }

  const assignmentAt = (det: string, emp: string): SupervisorAssignment | undefined =>
    (supsByDet.get(det) ?? []).find((s) => s.employee_id === emp)
  const tierPaidOn = (det: string, emp: string): boolean => {
    const s = assignmentAt(det, emp)
    return !!s && TIER_PAID_POSITIONS.has(s.position)
  }

  function roleFor(detachmentId: string, self: SupervisorAssignment): RowRole {
    const place = placement(detachmentId)
    if (!place || !TIER_PAID_POSITIONS.has(self.position)) return { kind: 'own' }
    const { pool } = place
    if (place.role === 'sub') {
      if (!tierPaidOn(pool.mainId, self.employee_id)) return { kind: 'sub-own-scope', pool, reason: 'no-main-row' }
      if (hasOverride(storedFor(detachmentId, self.employee_id))) return { kind: 'sub-own-scope', pool, reason: 'has-override' }
      return { kind: 'counted-on-main', pool }
    }
    const included = pool.subIds.flatMap((subId) => {
      if (!tierPaidOn(subId, self.employee_id)) return []
      const s = storedFor(subId, self.employee_id)
      return hasOverride(s) ? [] : [{ detachmentId: subId, stored: s }]
    })
    return { kind: 'main-pooled', pool, included }
  }

  function compute(args: ComputeScopedArgs): ScopedAllowance {
    const { detachmentId, self, tiers, supportRates } = args
    const stored = storedFor(detachmentId, self.employee_id)
    const ownTotal = ownTotalActual(stored)
    const role = roleFor(detachmentId, self)

    if (role.kind === 'counted-on-main') {
      return {
        handled: null, standard: null, total_actual: null, excess_lacking: null, own_total_actual: ownTotal,
        pool: { kind: 'counted-on-main', mainId: role.pool.mainId, mainName: role.pool.mainName, own_total_actual: ownTotal },
      }
    }

    if (role.kind === 'main-pooled') {
      const actual_client = sumAmounts([stored.client_subsidized, ...role.included.map((i) => i.stored.client_subsidized)])
      const actual_agency = sumAmounts([stored.agency_subsidized, ...role.included.map((i) => i.stored.agency_subsidized)])
      const pooled = pooledHeadcount(role.pool.memberIds)
      const computed = computeAllowanceRow({
        self,
        siblings: pooledSiblings(role.pool),
        headcount: pooled,
        tiers,
        stored: { ...stored, client_subsidized: asText(actual_client), agency_subsidized: asText(actual_agency) },
        supportRates,
      })
      const included: PoolIncludedActual[] = []
      for (const i of role.included) {
        const t = ownTotalActual(i.stored)
        if (t !== null) included.push({ detachment_id: i.detachmentId, name: nameOf(i.detachmentId), total_actual: t })
      }
      return {
        ...computed,
        own_total_actual: ownTotal,
        pool: {
          kind: 'main-pooled', subCount: role.pool.subIds.length, members: memberFigures(role.pool), pooled, included,
          included_total: included.reduce((n, i) => n + i.total_actual, 0), actual_client, actual_agency,
        },
      }
    }

    const computed = computeAllowanceRow({
      // supsByDet is readonly (PoolScopeInput); ComputeInput.siblings is a mutable array -> copy at this boundary (E2 recheck P2#5).
      self, siblings: [...(supsByDet.get(detachmentId) ?? [])], headcount: ownHeadcount(detachmentId), tiers, stored, supportRates,
    })
    return {
      ...computed,
      own_total_actual: ownTotal,
      pool: role.kind === 'sub-own-scope' ? { kind: 'sub-own-scope', mainId: role.pool.mainId, mainName: role.pool.mainName, reason: role.reason } : null,
    }
  }

  return {
    ownHeadcount,
    headcountScope(detachmentId) {
      const place = placement(detachmentId)
      if (!place) return { kind: 'own' }
      if (place.role === 'sub') return { kind: 'pool-sub', mainId: place.pool.mainId, mainName: place.pool.mainName }
      return { kind: 'pool-main', members: memberFigures(place.pool), pooled: pooledHeadcount(place.pool.memberIds) }
    },
    rowRole(detachmentId, employeeId) {
      const self = assignmentAt(detachmentId, employeeId)
      return self ? roleFor(detachmentId, self) : { kind: 'own' }
    },
    compute,
    computeAnchored(args) {
      const first = compute(args)
      if (first.pool?.kind !== 'counted-on-main') return { detachmentId: args.detachmentId, result: first }
      const mainId = first.pool.mainId
      const mainSelf = (supsByDet.get(mainId) ?? []).find((s) => s.employee_id === args.self.employee_id && TIER_PAID_POSITIONS.has(s.position))
      if (!mainSelf) return { detachmentId: args.detachmentId, result: first }
      return { detachmentId: mainId, result: compute({ ...args, detachmentId: mainId, self: mainSelf }) }
    },
    rosterAssignment(clusterDetIds, employeeId) {
      // Legacy rule: the cluster's FIRST detachment (alphabetical). Kept whenever the person is assigned there.
      const first = clusterDetIds[0]
      const firstSelf = first === undefined ? undefined : assignmentAt(first, employeeId)
      if (first !== undefined && firstSelf) return { detachmentId: first, self: firstSelf }
      // Not on the first detachment: only a POOLED tier-paid assignment rescues the row (an unpooled cluster stays blank, as today).
      let best: { detachmentId: string; self: SupervisorAssignment } | null = null
      for (const d of clusterDetIds) {
        const s = assignmentAt(d, employeeId)
        if (!s || !TIER_PAID_POSITIONS.has(s.position) || !placement(d)) continue
        if (!best || positionRank(s.position) < positionRank(best.self.position)) best = { detachmentId: d, self: s }
      }
      return best
    },
  }
}

/** E-R4: what a row contributes to a money roll-up when rows are filtered individually. The pooled actual sits on the MAIN row
 *  (Client + Agency = Total there); a counted-on-main sub row contributes nothing (its money moved to the main). null = a plain
 *  row: roll-ups keep reading its own stored strings exactly as today. */
export function attributedAmounts(scoped: ScopedAllowance): { client: number | null; agency: number | null } | null {
  if (scoped.pool?.kind === 'main-pooled') return { client: scoped.pool.actual_client, agency: scoped.pool.actual_agency }
  if (scoped.pool?.kind === 'counted-on-main') return { client: null, agency: null }
  return null
}

/** How many stored all-blank rows are NOT "missing an actual" because of pooling (launchpad count): a counted-on-main
 *  sub row never needs its own actual; a main row is covered once any sub row of the same person has money recorded.
 *  Classifies by (detachment, person) role, so closed-range blank rows of a funded pool are covered too (E-R5). */
export function pooledBlankRowsNotMissing(scope: PoolScope, blank: { detachment_id: string; employee_id: string }[]): number {
  let n = 0
  for (const r of blank) {
    const role = scope.rowRole(r.detachment_id, r.employee_id)
    if (role.kind === 'counted-on-main') n++
    else if (role.kind === 'main-pooled' && role.included.some((i) => ownTotalActual(i.stored) !== null)) n++
  }
  return n
}
