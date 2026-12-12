// Pure builder for the roster's Manpower Matrix on POOLS (spec §4 / §8). The page fetches; this file decides.
// One formula: a main + its live subs is ONE atom built from the raw rows of every member
// (lib/demand/pool-inputs.ts), several atoms combine in lib/demand/relievers.ts — nothing is re-derived here.
//
// Scope (§8): a pool the viewer reaches through its main is 'full' — all members' permanent lines and staff pool in
// (out-of-scope members count only, their IDOF labels are replaced). A pool reached only through a sub is 'sub-only':
// the builder reads ONLY the in-scope members' rows and staff, never the main's, so the pool's numbers cannot reach
// the page payload. Figures come from the full pools; if the scope holds no full pool the sub-only members stand
// alone and the verdict is hidden.
import type { IdofEntry } from '@/types/master-lists'
import { staffCounts, type StaffRow } from '@/lib/staffing/on-duty'
import { buildPoolAtom, type PoolAtom } from '@/lib/demand/pool-inputs'
import { combineAtoms, parseRelieverRatio } from '@/lib/demand/relievers'
import type { PoolVisibility } from '@/lib/detachments/pools'
import { countLedgerForStore, isSavedCountStandIn, type SavedCountStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { ManpowerMatrixData } from './ManpowerMatrix'
import { POOLED_IDOF_SOURCE_LABEL } from './constants'

export type RosterPoolInput = {
  mainId: string; mainName: string; memberIds: string[]; subIds: string[]; relieverRatio: string | null
  visibility: PoolVisibility
  idofRows: IdofEntry[]            // all members' rows (both post types)
  staff: StaffRow[]                // all members' staff (counts only for out-of-scope members)
  /** Each member's saved counts + status + start date (countLedgerForStore). REQUIRED so a caller that forgets them fails
   *  typecheck. The builder reads only the members it carries. */
  stores: ReadonlyMap<string, SavedCountStore>
  /** Ids a PERMANENT IDOF covers, date-free (loadPermanentCoverage): case (b), the callers' IDOF reads are date-filtered or scoped. */
  covered: ReadonlySet<string>
  /** Each member's OWN reliever ratio. Read only when a sub stands alone (sub-only scope); a missing entry means no ratio. */
  subRatios?: Record<string, string | null>
}

type WeekDay = ManpowerMatrixData['weekly'][number]
const DAYS: WeekDay['day'][] = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
const DS_KEYS = ['mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count', 'sun_ds_count'] as const
const NS_KEYS = ['mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count', 'sun_ns_count'] as const

type Unit = { atom: PoolAtom; idofRows: IdofEntry[]; staff: StaffRow[] }

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

function idofLabel(r: IdofEntry): string {
  if (r.idof_number) return String(r.idof_number)
  const id = String(r.id ?? '')
  return id ? id.slice(-8) : '?'
}

export function buildRosterMatrix(args: {
  pools: RosterPoolInput[]; scopeIds: ReadonlySet<string>; detNames: ReadonlyMap<string, string>
  overdueIds: ReadonlySet<string>; mainOfficeId: string | null; today: string
  displayRatio: string | null      // MDDBDO K for a multi-atom unit (the page's existing ratio pick)
  relieverPositionGuardIds: ReadonlySet<string>   // reliever-position guards (display): counted only when in scope AND on duty
}): ManpowerMatrixData {
  const { pools, scopeIds, detNames, overdueIds, mainOfficeId, today, displayRatio, relieverPositionGuardIds } = args
  const staffOpts = { overdueIds, mainOfficeId }

  const fullPools = pools.filter((p) => p.visibility === 'full')
  const subOnlyPools = pools.filter((p) => p.visibility === 'sub-only')

  const unit = (mainId: string, memberIds: string[], ratio: string | null, p: RosterPoolInput): Unit => {
    const { idofRows, staff } = p
    const members = new Set(memberIds)
    // The COUNT ledger per member: its IDOF rows plus the saved-count stand-in for an active store no permanent IDOF covers.
    // Weekly counts and the atom both read it; labels never see a stand-in's id (see the label below).
    const rows = memberIds.flatMap((m) => {
      const real = idofRows.filter((r) => r.detachment_id === m)
      const st = p.stores.get(m)
      return st ? countLedgerForStore(real, st, p.covered.has(m)) : real
    })
    const people = staff.filter((s) => s.detachment_id !== null && members.has(s.detachment_id))
    const atom = buildPoolAtom({
      mainId, memberIds, relieverRatio: ratio, idofRows: rows, staff: people, overdueIds, mainOfficeId, today,
    })
    return { atom, idofRows: rows, staff: people }
  }

  // Full pools: every member's raw rows pool in. No full pool: each in-scope sub-only member stands alone at its
  // own ratio, from its OWN rows and staff only (never the pool's).
  const units: Unit[] = fullPools.length > 0
    ? fullPools.map((p) => unit(p.mainId, p.memberIds, p.relieverRatio, p))
    : subOnlyPools.flatMap((p) =>
        p.memberIds
          .filter((id) => scopeIds.has(id))
          .map((id) => unit(id, [id], p.subRatios?.[id] ?? null, p)))
  const verdictHidden = fullPools.length === 0 && units.length > 0

  const pooledNotes = subOnlyPools.flatMap((p) =>
    p.subIds.filter((id) => scopeIds.has(id)).map((id) => ({ subName: detNames.get(id) ?? 'Sub-detachment', mainName: p.mainName })))
  const poolLabel = (() => {
    const parts = fullPools.filter((p) => p.subIds.length > 0)
      .map((p) => `${p.mainName} + ${plural(p.subIds.length, 'sub-detachment', 'sub-detachments')}`)
    return parts.length > 0 ? `Pooled: ${parts.join(' · ')}` : null
  })()

  const atoms = units.map((u) => u.atom)
  const f = combineAtoms(atoms, displayRatio)

  // ── Per-day table: permanent lines effective today, increases → guardNo*, decreases → reduction*, summed over
  //    the members. A line of a member outside the viewer's scope counts but is labelled generically.
  const week = DAYS.map(() => ({ guardNoDs: 0, guardNoNs: 0, reductionDs: 0, reductionNs: 0 }))
  const src = DAYS.map(() => ({ ds: [] as string[], ns: [] as string[], reductionDs: [] as string[], reductionNs: [] as string[] }))
  for (const u of units) {
    for (const r of u.idofRows) {
      if (r.post_type !== 'permanent') continue
      if (r.start_date && today < r.start_date) continue
      if (r.end_date && today > r.end_date) continue
      // A saved-count stand-in is labelled "Saved count" only inside the viewer's scope; outside it the generic pooled label
      // keeps an out-of-scope store from being revealed. A stand-in never goes through idofLabel (its id is synthetic).
      const label = !scopeIds.has(r.detachment_id) ? POOLED_IDOF_SOURCE_LABEL : isSavedCountStandIn(r) ? 'Saved count' : idofLabel(r)
      const row = r as unknown as Record<string, number | null | undefined>
      DAYS.forEach((_, i) => {
        const ds = Number(row[DS_KEYS[i]] ?? 0)
        const ns = Number(row[NS_KEYS[i]] ?? 0)
        if (ds === 0 && ns === 0) return
        if (r.request_type === 'increase') {
          if (ds !== 0) { week[i].guardNoDs += ds; src[i].ds.push(label) }
          if (ns !== 0) { week[i].guardNoNs += ns; src[i].ns.push(label) }
        } else if (r.request_type === 'decrease') {
          if (ds !== 0) { week[i].reductionDs += ds; src[i].reductionDs.push(label) }
          if (ns !== 0) { week[i].reductionNs += ns; src[i].reductionNs.push(label) }
        }
      })
    }
  }
  const dedupe = (xs: string[]) => Array.from(new Set(xs))
  const weekly: ManpowerMatrixData['weekly'] = DAYS.map((day, i) => ({
    day, ...week[i],
    idofSources: { ds: dedupe(src[i].ds), ns: dedupe(src[i].ns), reductionDs: dedupe(src[i].reductionDs), reductionNs: dedupe(src[i].reductionNs) },
  }))

  // ── Sums of the atoms' own inputs (the atoms stay the single source for every number).
  let requiredRegularDs = 0, requiredRegularNs = 0, totalReductionDs = 0, totalReductionNs = 0
  let regRelieverDs = 0, regRelieverNs = 0, redRelieverDs = 0, redRelieverNs = 0
  let augmentationDs = 0, augmentationNs = 0, neededTodayDs = 0, neededTodayNs = 0
  for (const a of atoms) {
    requiredRegularDs += a.weekPeakDs
    requiredRegularNs += a.weekPeakNs
    totalReductionDs += a.weekRedDs
    totalReductionNs += a.weekRedNs
    if (a.k) {
      regRelieverDs += a.weekPeakDs / a.k
      regRelieverNs += a.weekPeakNs / a.k
      redRelieverDs += a.weekRedDs / a.k
      redRelieverNs += a.weekRedNs / a.k
    }
    augmentationDs += a.augDs
    augmentationNs += a.augNs
    neededTodayDs += a.regDs + a.augDs
    neededTodayNs += a.regNs + a.augNs
  }

  // Display only: reliever-position guards that are on duty and inside the viewer's scope.
  let totalActiveRelievers = 0
  for (const u of units) {
    for (const s of u.staff) {
      if (!s.detachment_id || !scopeIds.has(s.detachment_id) || !relieverPositionGuardIds.has(s.id)) continue
      if (staffCounts([s], staffOpts).onDuty === 1) totalActiveRelievers++
    }
  }

  const lackingOrDayoffLabel: ManpowerMatrixData['lackingOrDayoffLabel'] =
    f.regularGap < 0 ? 'LACKING' : f.regularGap === 0 ? 'COMPLETE' : 'WITH_DAY_OFF'

  return {
    weekly,
    totalReductionDs,
    totalReductionNs,
    requiredRegularDs,
    requiredRegularNs,
    totalRequiredRegular: requiredRegularDs + requiredRegularNs,
    augmentationDs,
    augmentationNs,
    augmentationReductionDs: 0,
    augmentationReductionNs: 0,
    totalAugmentation: f.augToday,
    requiredRegularManpower: f.neededToday,
    regRelieverDs,
    regRelieverNs,
    regRelieverTotal: f.regRelieverFrac,
    redRelieverDs,
    redRelieverNs,
    redRelieverTotal: f.redRelieverFrac,
    netRequiredRelievers: f.relieversNeeded,
    totalActiveOnDuty: f.onDuty,
    displayOnDuty: f.onDuty,
    totalActiveRelievers,
    lackingOrDayoff: f.regularGap,
    lackingOrDayoffLabel,
    guardsOnDayOffToday: f.todayRed,
    relieverDelta: f.cushion - f.relieversNeeded,
    relieverDeltaLabel: f.status,
    relieverRatio: (atoms.length === 1 ? atoms[0].k : null) ?? parseRelieverRatio(displayRatio) ?? 1,
    neededTodayDs,
    neededTodayNs,
    incoming: f.incoming,
    verdictHidden,
    poolLabel,
    pooledNotes,
  }
}
