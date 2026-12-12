// Plain (non-test) module for the shared TS/SQL parity fixtures in pool-fixtures.json: the file's shape, the
// date anchoring rules and the world builder. Imported by pool-fixtures.test.ts and by Task 4's tap generator /
// parity tests — kept out of any *.test.ts so importing it never registers describe/it blocks. Format notes live
// in the JSON's `_format` key.
import type { IdofEntry } from '@/types/master-lists'
import type { StaffRow } from '@/lib/staffing/on-duty'
import { addDaysPHT } from '@/lib/datetime/pht'
import { countLedgerForStore, idofCoversStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

export interface FixtureDetachment {
  key: string; ratio: string; parent?: string; mainOffice?: boolean
  ds?: number; ns?: number        // the store's saved detachments.ds_count / ns_count (default 0)
  status?: string                 // default 'operational'
  start?: number | null           // detachments.start_date as days relative to the test date; omitted / null = NULL (unbounded)
}
export interface FixtureIdofLine {
  det: string; post: string; req: string  // post: permanent|temporary, req: increase|decrease (JSON imports widen literals to string)
  ds: number[]; ns: number[]; startOffset?: number; endOffset?: number
}
export interface FixtureStaffLine { det: string; type: string; status: string; n: number; overdue?: boolean }
export interface FixtureExpect {
  onDuty: number; incoming: number; regDs: number; regNs: number; augDs: number; augNs: number
  weekPeakDs: number; weekPeakNs: number; weekRed: number; todayRed: number; k: number; memberCount: number
  neededToday: number; regularGap: number; cushion: number; relieverDemandFrac: number
  relieversNeeded: number; lackingRelievers: number; status: string
}
export interface Fixture {
  name: string; dow: number
  detachments: FixtureDetachment[]; idof: FixtureIdofLine[]; staff: FixtureStaffLine[]
  subsStamped: string[]; rowsAbsent: string[]
  expectLegacyOnDutyCount?: Record<string, number>
  expect: Record<string, FixtureExpect>
}
export interface FixtureFile { _format?: string[]; fixtures: Fixture[] }

export const BASE_SUNDAY = '2026-10-11' // a Sunday; test date = BASE_SUNDAY + dow
export const DS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
export const NS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const

/** idof_entries.start_date is NOT NULL in the DB, so a line with no startOffset starts 30 days before the test date
 *  (the SQL generator does the same — TS and SQL read identical rows). endOffset omitted = NULL (open ended). */
export const DEFAULT_START_OFFSET = -30

/** The store a fixture detachment stands for, as countLedgerForStore needs it (the SQL generator inserts the same columns). */
export function fixtureStore(d: FixtureDetachment, today: string) {
  return {
    id: d.key, ds_count: d.ds ?? 0, ns_count: d.ns ?? 0, status: d.status ?? 'operational',
    start_date: d.start == null ? null : addDaysPHT(today, d.start),
  }
}

export function fixtureWorld(fx: Fixture) {
  const today = addDaysPHT(BASE_SUNDAY, fx.dow)
  const idofByDet = new Map<string, IdofEntry[]>()
  for (const l of fx.idof) {
    const row: Record<string, unknown> = {
      detachment_id: l.det, post_type: l.post, request_type: l.req,
      start_date: addDaysPHT(today, l.startOffset ?? DEFAULT_START_OFFSET),
      end_date: l.endOffset === undefined ? null : addDaysPHT(today, l.endOffset),
    }
    DS.forEach((k, i) => { row[k] = l.ds[i] })
    NS.forEach((k, i) => { row[k] = l.ns[i] })
    idofByDet.set(l.det, [...(idofByDet.get(l.det) ?? []), row as unknown as IdofEntry])
  }
  const staff: StaffRow[] = []
  const overdueIds = new Set<string>()
  for (const s of fx.staff) {
    for (let i = 0; i < s.n; i++) {
      const id = `${s.det}-${s.type}-${s.status}-${i}-${s.overdue ? 'o' : ''}`
      staff.push({ id, detachment_id: s.det, employee_type: s.type, status: s.status })
      if (s.overdue) overdueIds.add(id)
    }
  }
  const mainOfficeId = fx.detachments.find((d) => d.mainOffice)?.key ?? null
  // Each member's COUNT ledger: its rows plus the saved-count stand-in when the per-store rule gives it one (case (a): these are ALL
  // the store's rows, every date, so idofCoversStore decides). The SQL mirror is saved_count_standin_rows in compute_demand_snapshot.
  const ledgerByDet = new Map<string, IdofEntry[]>()
  for (const d of fx.detachments) {
    const rows = idofByDet.get(d.key) ?? []
    ledgerByDet.set(d.key, countLedgerForStore(rows, fixtureStore(d, today), idofCoversStore(rows)))
  }
  return { today, idofByDet, ledgerByDet, staff, overdueIds, mainOfficeId }
}
