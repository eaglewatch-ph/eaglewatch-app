// An atom = one pool (a main + its live subs, or one unlinked detachment) as ONE set of §4 inputs, built from
// the RAW rows of every member — never by summing per-member finished figures (Σ of weekly peaks ≠ peak of the
// summed week; Σ of clamped shifts ≠ clamp of the summed shift). SQL mirror: the pool_* CTEs of
// compute_demand_snapshot (supabase/migrations/20261222100200_saved_count_standin_sql.sql). Callers pass each member's
// COUNT ledger (countLedgerForStore: real rows + the saved-count stand-in; SQL saved_count_standin_rows). Parity:
// lib/demand/__fixtures__/pool-fixtures.json runs through both (pool-fixtures.test.ts + sub_detachments_parity.test.sql).
import type { IdofEntry } from '@/types/master-lists'
import { signedGdsForDate } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { aggregateRelieverWeek, parseRelieverRatio } from './relievers'
import { staffCounts, type StaffRow } from '@/lib/staffing/on-duty'

export type PoolAtom = {
  mainId: string
  memberIds: string[]
  relieverRatio: string | null   // the MAIN's ratio — applies to the whole pool (D2)
  k: number | null
  regDs: number; regNs: number   // max(0, signed permanent per shift), today
  augDs: number; augNs: number   // max(0, perm + temp) − reg, per shift, today (signed)
  weekPeakDs: number; weekPeakNs: number   // max over DOW of Σ permanent increases, per shift
  weekRedDs: number; weekRedNs: number   // Σ permanent decreases over the week, per shift (display)
  weekRed: number                // weekRedDs + weekRedNs (§4 input)
  todayRedDs: number; todayRedNs: number   // today's DOW permanent decreases (MDDBDO W)
  onDuty: number; incoming: number
}

// The caller must pre-filter `idofRows` and `staff` to `memberIds` — this function does not filter them.
export function buildPoolAtom(args: {
  mainId: string
  memberIds: string[]
  relieverRatio: string | null
  idofRows: IdofEntry[]          // ALL members' rows, both post types, any dates (filtered here)
  staff: StaffRow[]
  overdueIds: ReadonlySet<string>
  mainOfficeId: string | null
  today: string                  // PHT calendar day, "YYYY-MM-DD" — its weekday is read noon-anchored
}): PoolAtom {
  const { idofRows, today } = args
  const permDs = signedGdsForDate(idofRows, today, 'day', 'permanent')
  const permNs = signedGdsForDate(idofRows, today, 'night', 'permanent')
  const tempDs = signedGdsForDate(idofRows, today, 'day', 'temporary')
  const tempNs = signedGdsForDate(idofRows, today, 'night', 'temporary')
  const regDs = Math.max(0, permDs)
  const regNs = Math.max(0, permNs)
  const week = aggregateRelieverWeek(idofRows, today)
  const staff = staffCounts(args.staff, { overdueIds: args.overdueIds, mainOfficeId: args.mainOfficeId })
  return {
    mainId: args.mainId,
    memberIds: args.memberIds,
    relieverRatio: args.relieverRatio,
    k: parseRelieverRatio(args.relieverRatio),
    regDs,
    regNs,
    augDs: Math.max(0, permDs + tempDs) - regDs,
    augNs: Math.max(0, permNs + tempNs) - regNs,
    weekPeakDs: week.requiredRegularDs,
    weekPeakNs: week.requiredRegularNs,
    weekRedDs: week.reductionDs,
    weekRedNs: week.reductionNs,
    weekRed: week.reductionDs + week.reductionNs,
    todayRedDs: week.todayReductionDs,
    todayRedNs: week.todayReductionNs,
    onDuty: staff.onDuty,
    incoming: staff.incoming,
  }
}
