import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { aggregateClusterRow, sectionTotals } from '../totals'
import { rowMddbdoK, rowRatioLabel, mddbdoVerdictClass } from '../row-mddbdo'
import { clusterWithPools, makePoolOf, memberRowCluster } from '../grouping'
import type { Cluster, ClusterRow, DemandSnapshotRow, DetachmentRef } from '../types'
import { snapRow } from './snapshot-row-factory'
import { LEGACY_BY_ID, LEGACY_CLUSTER, LEGACY_SINGLE, LEGACY_SNAPS_BY_ID } from './legacy-cluster-fixture'

const det = (id: string, name: string, ratio: DetachmentRef['reliever_ratio'] = '6:1'): DetachmentRef =>
  ({ id, name, area: 'NCR', reliever_ratio: ratio, client_id: 'c1', client_name: 'Acme' })
const byId = (...ds: DetachmentRef[]) => new Map(ds.map((d) => [d.id, d]))
const snaps = (...rs: DemandSnapshotRow[]) => new Map(rs.map((r) => [r.detachment_id, r]))
const cluster = (ids: string[], ratio: Cluster['workRestRatio'], key = 'k'): Cluster =>
  ({ key, detachmentIds: ids, label: ids.join(' / '), area: 'NCR', saEmployeeId: null, clientNames: ['Acme'], workRestRatio: ratio })

// A stamped MAIN row: pool 14 on duty (+2 incoming), reg 9/3, aug +2/-1, week peak 10/4, week red 3, today red 1, K 4.
// Its LEGACY columns are deliberately different (99s) to prove the pooled path never reads them.
const mainRow = (id: string, over: Partial<DemandSnapshotRow> = {}): DemandSnapshotRow => snapRow(id, {
  pool_detachment_id: id, pool_on_duty: 14, pool_incoming: 2, pool_reg_ds: 9, pool_reg_ns: 3, pool_aug_ds: 2, pool_aug_ns: -1,
  pool_week_peak_ds: 10, pool_week_peak_ns: 4, pool_week_red: 3, pool_today_red: 1, pool_k: 4, pool_reliever_demand_frac: 2.75, pool_member_count: 2,
  on_duty_count: 99, regular_ds_count: 99, regular_ns_count: 99, augment_ds_count: 99, augment_ns_count: 99,
  req_reg_gds: 99, gd_dow_reductions: 99, actual_reliever: 99, req_reliever_4_1: 7, req_reliever_6_1: 5,
  status_sl: 1, tag_incomplete: 1, actual_gds: 12,
  ...over,
})
// A stamped SUB row: no pool figures; legacy columns present; status counts are the sub's own.
const subRow = (id: string, mainId: string, over: Partial<DemandSnapshotRow> = {}): DemandSnapshotRow => snapRow(id, {
  pool_detachment_id: mainId, on_duty_count: 7, regular_ds_count: 5, regular_ns_count: 0, req_reg_gds: 5, actual_reliever: 3,
  status_sl: 2, status_awol: 1, tag_incomplete: 2, actual_gds: 6, req_reliever_4_1: 2, req_reliever_6_1: 1,
  ...over,
})

describe('aggregateClusterRow — all-legacy rows (launch day, before the first pooled snapshot)', () => {
  const golden = JSON.parse(readFileSync(new URL('./legacy-cluster-row.golden.json', import.meta.url), 'utf8')) as {
    rows: ClusterRow[]; total: Record<string, unknown>
  }
  // Only additions vs the pre-change output: `incoming_count: 0`, `pooled_into: null`, and the section total's `lacking_or_dayoff`
  // (= Σ rows, which equals the old DemandTable expression on_duty − Σ regular for legacy rows).
  it('the cluster row is identical to the pre-change output', () => {
    const row = aggregateClusterRow(LEGACY_CLUSTER, LEGACY_BY_ID, LEGACY_SNAPS_BY_ID)
    expect(row).toEqual({ ...golden.rows[0], incoming_count: 0, pooled_into: null })
  })
  it('the singleton row is identical to the pre-change output', () => {
    const row = aggregateClusterRow(LEGACY_SINGLE, LEGACY_BY_ID, LEGACY_SNAPS_BY_ID)
    expect(row).toEqual({ ...golden.rows[1], incoming_count: 0, pooled_into: null })
  })
  it('the section total is identical to the pre-change output', () => {
    const rows = [aggregateClusterRow(LEGACY_CLUSTER, LEGACY_BY_ID, LEGACY_SNAPS_BY_ID), aggregateClusterRow(LEGACY_SINGLE, LEGACY_BY_ID, LEGACY_SNAPS_BY_ID)]
    const total = sectionTotals(rows)
    const onDuty = golden.total.on_duty_count as number
    const reg = (golden.total.regular_ds_count as number) + (golden.total.regular_ns_count as number)
    expect(total).toEqual({ ...golden.total, incoming_count: 0, lacking_or_dayoff: onDuty - reg })
  })
})

describe('aggregateClusterRow — stamped main + stamped sub', () => {
  const dets = byId(det('m', 'Main', '4:1'), det('s', 'Sub', '6:1'))
  const row = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(mainRow('m'), subRow('s', 'm')))

  it('headcount and §4 figures come from the main\'s pool columns', () => {
    expect(row.on_duty_count).toBe(14)
    expect(row.incoming_count).toBe(2)
    expect(row.regular_ds_count).toBe(9)
    expect(row.regular_ns_count).toBe(3)
    expect(row.augment_ds_count).toBe(2)
    expect(row.augment_ns_count).toBe(-1)
    expect(row.req_reg_gds).toBe(12)          // neededTodayRegular
    expect(row.manpower_total).toBe(13)       // neededToday = 12 + (2 - 1)
    expect(row.lacking_or_dayoff).toBe(1)     // regularGap = onDuty − neededToday = 14 − 13 (not 14 − 12 = 2)
    expect(row.actual_reliever).toBe(1)       // cushion
    expect(row.gd_dow_reductions).toBe(1)     // today's reductions
    expect(row.required_relievers_count).toBeCloseTo(14 / 4, 9)
    expect(row.reliever_dow_reductions).toBeCloseTo(3 / 4, 9)
    expect(row.reliever_total).toBe(2)        // floor(2.75)
    expect(row.lacking_relievers).toBe(1)     // max(0, 2 - 1)
    expect(row.theoretical_mddbdo).toBeCloseTo(14 / (1 + 1 / 4), 9)
  })
  it('the sub\'s legacy figures never leak into the pooled figures', () => {
    expect(row.on_duty_count).not.toBe(99 + 7)
    expect(row.regular_ds_count).not.toBe(99 + 5)
  })
  it('status and tag counts still sum over BOTH rows', () => {
    expect(row.status_sl).toBe(1 + 2)
    expect(row.status_awol).toBe(1)
    expect(row.tag_incomplete).toBe(1 + 2)
    expect(row.actual_gds).toBe(12 + 6)
    expect(row.pending_out_total).toBe(1 + 2 + 1)
    expect(row.tags_total).toBe(3)
  })
  it('legacy-only columns still sum the legacy columns over all rows', () => {
    expect(row.req_reliever_4_1).toBe(7 + 2)
    expect(row.req_reliever_6_1).toBe(5 + 1)
    expect(row.lacking_4_1).toBe(9 - (99 + 3))   // Σ req_reliever_4_1 − Σ actual_reliever (legacy)
  })
  describe('the sub\'s own expanded row (D11 / §8): posts from its own legacy columns, staff-derived cells blank', () => {
    const subDetRow = subRow('s', 'm', { regular_ds_count: 5, regular_ns_count: 1, augment_ds_count: 2, augment_ns_count: 3 })
    const subCluster = memberRowCluster(cluster(['m', 's'], '4:1'), 's', dets, (id) => (id === 's' ? 'm' : id))
    const subOnly = aggregateClusterRow(subCluster, dets, snaps(mainRow('m'), subDetRow))

    it('the label names the main: "Sub (pooled with Main)"', () => {
      expect(subCluster.label).toBe('Sub (pooled with Main)')
      expect(subCluster.detachmentIds).toEqual(['s'])
    })
    it('a member row of a non-sub keeps its plain name', () => {
      expect(memberRowCluster(cluster(['m', 's'], '4:1'), 'm', dets, (id) => (id === 's' ? 'm' : id)).label).toBe('Main')
    })
    it('Reg DS / Reg NS / Aug DS / Aug NS equal the sub\'s OWN legacy posts', () => {
      expect([subOnly.regular_ds_count, subOnly.regular_ns_count, subOnly.augment_ds_count, subOnly.augment_ns_count]).toEqual([5, 1, 2, 3])
      expect(subOnly.manpower_total).toBe(5 + 1 + 2 + 3)
    })
    it('on duty, Lack/DO, reliever, MDDBDO cells are blank (null), flagged as pooled into the main', () => {
      expect(subOnly.pooled_into).toBe('m')
      expect(subOnly.on_duty_count).toBeNull()
      expect(subOnly.lacking_or_dayoff).toBeNull()
      expect(subOnly.actual_reliever).toBeNull()
      expect(subOnly.required_relievers_count).toBeNull()
      expect(subOnly.reliever_dow_reductions).toBeNull()
      expect(subOnly.reliever_total).toBeNull()
      expect(subOnly.lacking_relievers).toBeNull()
      expect(subOnly.theoretical_mddbdo).toBeNull()
      expect(subOnly.incoming_count).toBe(0)
      expect(subOnly.status_sl).toBe(2)         // its own pool-invariant counts are still shown
    })
    it('a sub row never feeds a section total', () => {
      const without = sectionTotals([row])
      expect(sectionTotals([row, subOnly])).toEqual(without)
      expect(sectionTotals([subOnly]).on_duty_count).toBe(0)
      expect(sectionTotals([subOnly]).regular_ds_count).toBe(0)
    })
    it('the main\'s row (pooled) is not flagged', () => {
      expect(row.pooled_into).toBeNull()
    })
  })
  it('the section total sums incoming_count and the signed Lack/DO', () => {
    const t = sectionTotals([row, aggregateClusterRow(cluster(['x'], '6:1', 'kx'), byId(det('x', 'X')), snaps(mainRow('x', { pool_on_duty: 5, pool_incoming: 1 })))])
    expect(t.incoming_count).toBe(3)
    expect(t.lacking_or_dayoff).toBe(1 + (5 - 13))
  })
})

describe('aggregateClusterRow — past dates read STAMPED columns only (C10b)', () => {
  const pooledRows = () => [mainRow('m'), subRow('s', 'm')]

  it('(i) the main has since been terminated: its row is still loaded and pooled', () => {
    // The page loads now-terminated detachments for a past date; poolOf follows the stamp.
    const dets = [det('m', 'Main', '4:1'), det('s', 'Sub')]
    const stamps = new Map(pooledRows().map((r) => [r.detachment_id, r.pool_detachment_id]))
    const poolOf = makePoolOf({ stamps, isToday: false, parentOf: new Map([['s', null], ['m', null]]), loadedIds: new Set(['m', 's']) })
    const cl = clusterWithPools(dets, [], poolOf)
    expect(cl).toHaveLength(1)
    expect(cl[0].detachmentIds).toEqual(['m', 's'])
    const row = aggregateClusterRow(cl[0], byId(...dets), snaps(...pooledRows()))
    expect(row.on_duty_count).toBe(14)
    expect(row.reliever_total).toBe(2)
  })

  it('(ii) the sub was later unlinked / reparented: placement and figures follow the stamp, not today\'s parent', () => {
    const dets = [det('m', 'Main', '4:1'), det('s', 'Sub'), det('other', 'Other Main')]
    const stamps = new Map(pooledRows().map((r) => [r.detachment_id, r.pool_detachment_id]))
    // Today's parent is now 'other' (reparented). On a past date it must not matter; neither must a NULL parent.
    for (const parent of ['other', null] as const) {
      const poolOf = makePoolOf({ stamps, isToday: false, parentOf: new Map([['s', parent]]), loadedIds: new Set(['m', 's', 'other']) })
      const cl = clusterWithPools(dets, [], poolOf)
      const mainCluster = cl.find((c) => c.detachmentIds.includes('m'))!
      expect(mainCluster.detachmentIds).toEqual(['m', 's'])
      expect(cl.find((c) => c.detachmentIds.includes('other'))!.detachmentIds).toEqual(['other'])
      const row = aggregateClusterRow(mainCluster, byId(...dets), snaps(...pooledRows()))
      expect(row.on_duty_count).toBe(14)
    }
  })

  it('(iii) the main\'s ratio changed since: K comes from pool_k, not the live ratio', () => {
    // Live detachment ratio is now 6:1 (and so is the cluster's); the stamp says K was 4 that day.
    const dets = byId(det('m', 'Main', '6:1'), det('s', 'Sub', '6:1'))
    const row = aggregateClusterRow(cluster(['m', 's'], '6:1'), dets, snaps(...pooledRows()))
    expect(row.required_relievers_count).toBeCloseTo(14 / 4, 9)   // not 14/6
    expect(row.reliever_total).toBe(2)                             // floor(2.75); at 6:1 it would be 1
    expect(row.theoretical_mddbdo).toBeCloseTo(14 / (1 + 1 / 4), 9)
  })

  it('(iii-b) the displayed Work-Rest Ratio and the MDDBDO verdict colour follow the STAMPED K, not the live ratio', () => {
    // pool: cushion 2, today red 1, week peaks 12 + 0 -> MDDBDO 12 / (2 + 1/4) = 5.33. Stamped K 4 -> noncompliant (red);
    // the live ratio is now 6:1, against which 5.33 would read green. The row must show 4:1 and red.
    const dets = byId(det('m', 'Main', '6:1'))
    const row = aggregateClusterRow(cluster(['m'], '6:1'), dets,
      snaps(mainRow('m', { pool_on_duty: 15, pool_week_peak_ds: 12, pool_week_peak_ns: 0 })))
    expect(row.theoretical_mddbdo).toBeCloseTo(12 / 2.25, 9)
    expect(row.mddbdo_k).toBe(4)
    expect(rowMddbdoK(row)).toBe(4)
    expect(rowRatioLabel(row)).toBe('4:1')
    expect(mddbdoVerdictClass(row)).toContain('text-red-600')
    // control: the same figure judged against the live 6:1 would have been green (the pre-fix behaviour)
    expect(mddbdoVerdictClass({ ...row, mddbdo_k: undefined })).toContain('text-emerald-700')
  })

  it('(iii-c) a stamped pool with no parseable K shows no ratio and a neutral verdict', () => {
    const dets = byId(det('m', 'Main', '4:1'))
    const row = aggregateClusterRow(cluster(['m'], '4:1'), dets, snaps(mainRow('m', { pool_k: null })))
    expect(row.mddbdo_k).toBeNull()
    expect(rowRatioLabel(row)).toBeNull()
    expect(mddbdoVerdictClass(row)).toBe('text-gray-400')
  })

  it('(iii-d) a multi-pool cluster row uses the cluster ratio for the MDDBDO K; a legacy row keeps the live ratio', () => {
    const dets = byId(det('m', 'Main', '4:1'), det('n', 'Other', '4:1'))
    const two = aggregateClusterRow(cluster(['m', 'n'], '4:1'), dets,
      snaps(mainRow('m'), mainRow('n', { pool_detachment_id: 'n' })))
    expect(two.mddbdo_k).toBe(4)
    const legacyRow = aggregateClusterRow(LEGACY_CLUSTER, LEGACY_BY_ID, LEGACY_SNAPS_BY_ID)
    expect(legacyRow.mddbdo_k).toBeUndefined()
    expect(rowMddbdoK(legacyRow)).toBe(rowMddbdoK({ ...legacyRow, mddbdo_k: undefined }))
    expect(rowRatioLabel(legacyRow)).toBe(LEGACY_CLUSTER.workRestRatio)
  })

  it('a stamped main with pool_k NULL (unparseable ratio): reliever demand 0, MDDBDO null, nothing NaN', () => {
    const dets = byId(det('m', 'Main', '4:1'))
    const row = aggregateClusterRow(cluster(['m'], '4:1'), dets, snaps(mainRow('m', { pool_k: null })))
    expect(row.reliever_total).toBe(0)
    expect(row.required_relievers_count).toBe(0)
    expect(row.reliever_dow_reductions).toBe(0)
    expect(row.lacking_relievers).toBe(0)
    expect(row.theoretical_mddbdo).toBeNull()
    expect(row.on_duty_count).toBe(14)
  })

  it('pool_k delivered as the string "4" (PostgREST numeric) works the same', () => {
    const dets = byId(det('m', 'Main', '4:1'))
    const row = aggregateClusterRow(cluster(['m'], '4:1'), dets, snaps(mainRow('m', { pool_k: '4' })))
    expect(row.reliever_total).toBe(2)
  })
})

describe('aggregateClusterRow — MIXED day (some rows stamped, some legacy) never yields NULL / NaN / blank figures', () => {
  // e.g. a recompute mid-day, or a detachment that only got its first row after launch.
  const dets = byId(det('m', 'Main', '4:1'), det('s', 'Sub', '6:1'), det('L', 'Legacy', '5:1'))
  const legacy = snapRow('L', {
    actual_gds: 4, on_duty_count: 4, req_reg_gds: 3, regular_ds_count: 3, regular_ns_count: 0, gd_dow_reductions: 1, actual_reliever: 1, status_int: 1,
  })
  const NUMERIC: (keyof ClusterRow)[] = [
    'on_duty_count', 'incoming_count', 'regular_ds_count', 'regular_ns_count', 'augment_ds_count', 'augment_ns_count',
    'req_reg_gds', 'manpower_total', 'lacking_or_dayoff', 'actual_reliever', 'gd_dow_reductions', 'actual_gds',
    'pending_out_total', 'tags_total', 'lacking_4_1', 'lacking_6_1', 'gross_req_reliever', 'net_req_reliever',
    'required_relievers_count', 'reliever_dow_reductions', 'reliever_total', 'lacking_relievers', 'theoretical_mddbdo',
  ]
  const expectAllFinite = (row: ClusterRow) => {
    for (const k of NUMERIC) {
      const v = row[k]
      expect(typeof v, `${String(k)} should be a number`).toBe('number')
      expect(Number.isFinite(v as number), `${String(k)} finite`).toBe(true)
    }
  }

  it('stamped main + stamped sub + legacy member in one cluster', () => {
    const row = aggregateClusterRow(cluster(['m', 's', 'L'], '4:1'), dets, snaps(mainRow('m'), subRow('s', 'm'), legacy))
    expectAllFinite(row)
    // two atoms: the stamped pool (K 4) and the legacy detachment (own ratio 5:1)
    expect(row.on_duty_count).toBe(14 + 4)
    expect(row.incoming_count).toBe(2)
    expect(row.regular_ds_count).toBe(9 + 3)
    expect(row.required_relievers_count).toBeCloseTo(14 / 4 + 3 / 5, 9)
    expect(row.reliever_dow_reductions).toBeCloseTo(3 / 4 + 1 / 5, 9)
    expect(row.reliever_total).toBe(Math.floor(14 / 4 + 3 / 5 - (3 / 4 + 1 / 5) + 1e-9))
    expect(row.theoretical_mddbdo).not.toBeNull()
  })

  it('a legacy member whose detachment has no ratio contributes no reliever demand but stays finite', () => {
    const noRatio = new Map(dets)
    noRatio.set('L', { ...det('L', 'Legacy'), reliever_ratio: null as unknown as DetachmentRef['reliever_ratio'] })
    const row = aggregateClusterRow(cluster(['m', 's', 'L'], '4:1'), noRatio, snaps(mainRow('m'), subRow('s', 'm'), legacy))
    expectAllFinite(row)
    expect(row.required_relievers_count).toBeCloseTo(14 / 4, 9)
  })

  it('a pool whose main row is missing (only the sub row exists) is blank (null), never NaN', () => {
    const row = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(subRow('s', 'm')))
    expect(row.on_duty_count).toBeNull()
    expect(row.status_sl).toBe(2)
    expect(row.reliever_total).toBeNull()   // no atom at all: blank-by-design for a sub-only view, never NaN
  })

  it('a pooled cluster next to a legacy-only cluster: the section total stays finite', () => {
    const rows = [
      aggregateClusterRow(cluster(['m', 's'], '4:1', 'k1'), dets, snaps(mainRow('m'), subRow('s', 'm'))),
      aggregateClusterRow(cluster(['L'], '5:1', 'k2'), dets, snaps(legacy)),
    ]
    const t = sectionTotals(rows)
    for (const v of Object.values(t)) if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true)
    expect(t.on_duty_count).toBe(18)
  })
})

// Per-site split of a pooled row's authorized Reg DS/NS (issue #2606). A wrong split would tell a reviewer the pool
// is built from numbers that do not add up to the figure on screen, so it is shown only when it sums to the total.
describe('aggregateClusterRow — pool_split (Reg DS/NS per site of a pooled row)', () => {
  const dets = byId(det('m', 'Cyber Park', '4:1'), det('s', 'Cyber Park ADHOC', '4:1'), det('L', 'Legacy', '5:1'))
  // pool total 16/16 = main 8/8 + sub 8/8 (each row's OWN regular_* columns)
  const main = (over: Partial<DemandSnapshotRow> = {}) =>
    mainRow('m', { pool_reg_ds: 16, pool_reg_ns: 16, regular_ds_count: 8, regular_ns_count: 8, ...over })
  const sub = (over: Partial<DemandSnapshotRow> = {}) =>
    subRow('s', 'm', { regular_ds_count: 8, regular_ns_count: 8, ...over })

  it('the pooled row lists each site\'s own DS/NS, main first, and the parts add up to the shown total', () => {
    const row = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(main(), sub()))
    expect(row.regular_ds_count).toBe(16)
    expect(row.pool_split).toEqual([
      { id: 'm', name: 'Cyber Park', ds: 8, ns: 8 },
      { id: 's', name: 'Cyber Park ADHOC', ds: 8, ns: 8 },
    ])
  })
  it('the main\'s own expanded row (a cluster of the main alone) shows the same split', () => {
    const mainOnly = memberRowCluster(cluster(['m', 's'], '4:1'), 'm', dets, (id) => (id === 's' ? 'm' : id))
    const row = aggregateClusterRow(mainOnly, dets, snaps(main(), sub()))
    expect(row.pool_split?.map((p) => p.name)).toEqual(['Cyber Park', 'Cyber Park ADHOC'])
  })
  it('a sub with 0 posts is still listed', () => {
    const row = aggregateClusterRow(
      cluster(['m', 's'], '4:1'), dets,
      snaps(main({ pool_reg_ds: 8, pool_reg_ns: 8 }), sub({ regular_ds_count: 0, regular_ns_count: 0 })),
    )
    expect(row.pool_split?.map((p) => [p.name, p.ds, p.ns])).toEqual([['Cyber Park', 8, 8], ['Cyber Park ADHOC', 0, 0]])
  })
  it('members that do not add up to the pool total (a saved-count stand-in, a clamped decrease) show NO split', () => {
    const row = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(main({ pool_reg_ds: 17 }), sub()))
    expect(row.regular_ds_count).toBe(17)
    expect(row.pool_split).toBeUndefined()
  })
  it('a pool with a member row missing (pool_member_count 3, two rows) shows NO split', () => {
    const row = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(main({ pool_member_count: 3 }), sub()))
    expect(row.pool_split).toBeUndefined()
  })
  // #3418: pool_member_count counts every LIVE member, but the writer inserts rows only for members with demand. The stamped
  // pool_member_ids lists the same members (every live one), so a listed member with no row reads as 0 posts and the split of a complete pool shows.
  it('(#3418) a pool_member_ids list of 3 with only 2 rows shows the split (the listed empty live sub has no row and is not shown)', () => {
    const row = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(main({ pool_member_count: 3, pool_member_ids: ['e', 'm', 's'] }), sub()))
    expect(row.pool_split?.map((p) => [p.name, p.ds, p.ns])).toEqual([['Cyber Park', 8, 8], ['Cyber Park ADHOC', 8, 8]])
  })
  it('(#3418) a listed member with no row that HAD posts: the rows no longer add up to the pool total, NO split', () => {
    const row = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(main({ pool_member_count: 3, pool_member_ids: ['e', 'm', 's'], pool_reg_ds: 20 }), sub()))
    expect(row.regular_ds_count).toBe(20)
    expect(row.pool_split).toBeUndefined()
  })
  it('(#3423 R6-B1 shape) the count matches but the sub row is not the member the list names: NO split', () => {
    // 's' is stamped to 'm' (a restamped foreign sub with equal staffing); the list says the pool held 'm' and 'x'
    const row = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(main({ pool_member_count: 2, pool_member_ids: ['m', 'x'] }), sub()))
    expect(row.regular_ds_count).toBe(16)
    expect(row.pool_split).toBeUndefined()
  })
  it('(R1-B4) a list with a repeated id ([m, m]) is not the rows {m, s}: NO split (a hand-written backfill could carry one; the column has no constraint)', () => {
    const row = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(main({ pool_member_count: 2, pool_member_ids: ['m', 'm'] }), sub()))
    expect(row.regular_ds_count).toBe(16)
    expect(row.pool_split).toBeUndefined()
  })
  it('(R5-B1) pool_split_unknown hides the split of a main whose list matches its rows and whose figures add up (a cross-pool merge restamped a foreign sub into it)', () => {
    const row = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(main({ pool_member_count: 2, pool_member_ids: ['m', 's'], pool_split_unknown: true }), sub()))
    expect(row.regular_ds_count).toBe(16)
    expect(row.pool_split).toBeUndefined()
  })
  it('(R2) an EMPTY list (nothing writes one now) is still read as unknown: NO split, though the rows would add up', () => {
    const row = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(main({ pool_member_count: 2, pool_member_ids: [] }), sub()))
    expect(row.regular_ds_count).toBe(16)
    expect(row.pool_split).toBeUndefined()
  })
  it('(R2-B1) a pool whose list names a second site but no sub row survives, its main\'s own posts below the pool total, next to a pool with a sub: NO split, never the whole total on the main', () => {
    const d2 = byId(det('m', 'A', '4:1'), det('m2', 'B', '4:1'), det('s2', 'B sub', '4:1'))
    const rows = snaps(
      mainRow('m', { pool_reg_ds: 5, pool_reg_ns: 0, regular_ds_count: 2, regular_ns_count: 0, pool_member_count: 2, pool_member_ids: ['m', 'x'] }),
      mainRow('m2', { pool_reg_ds: 8, pool_reg_ns: 8, regular_ds_count: 4, regular_ns_count: 4, pool_member_count: 2, pool_member_ids: ['m2', 's2'] }),
      subRow('s2', 'm2', { regular_ds_count: 4, regular_ns_count: 4 }),
    )
    const row = aggregateClusterRow(cluster(['m', 'm2', 's2'], '4:1'), d2, rows)
    expect(row.regular_ds_count).toBe(13)
    expect(row.pool_split).toBeUndefined()
  })
  it('(R2-B1) the same pool whose main\'s own posts equal the pool total (the listed empty member had none) shows the split', () => {
    const d2 = byId(det('m', 'A', '4:1'), det('m2', 'B', '4:1'), det('s2', 'B sub', '4:1'))
    const rows = snaps(
      mainRow('m', { pool_reg_ds: 5, pool_reg_ns: 0, regular_ds_count: 5, regular_ns_count: 0, pool_member_count: 2, pool_member_ids: ['m', 'x'] }),
      mainRow('m2', { pool_reg_ds: 8, pool_reg_ns: 8, regular_ds_count: 4, regular_ns_count: 4, pool_member_count: 2, pool_member_ids: ['m2', 's2'] }),
      subRow('s2', 'm2', { regular_ds_count: 4, regular_ns_count: 4 }),
    )
    const row = aggregateClusterRow(cluster(['m', 'm2', 's2'], '4:1'), d2, rows)
    expect(row.pool_split?.map((p) => [p.id, p.ds, p.ns])).toEqual([['m', 5, 0], ['m2', 4, 4], ['s2', 4, 4]])
  })
  it('a row with no list (written before pool_member_ids) keeps the count check: 2 = 1 + 1 shows, 3 does not', () => {
    const shown = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(main({ pool_member_count: 2, pool_member_ids: null }), sub()))
    expect(shown.pool_split?.map((p) => p.id)).toEqual(['m', 's'])
    const hidden = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(main({ pool_member_count: 3, pool_member_ids: null }), sub()))
    expect(hidden.pool_split).toBeUndefined()
  })
  it('(R7-B1) a row with no list that a merge flagged pool_split_unknown shows NO split though its count and sum add up (the flag is read before the count check)', () => {
    const row = aggregateClusterRow(cluster(['m', 's'], '4:1'), dets, snaps(main({ pool_member_count: 2, pool_member_ids: null, pool_split_unknown: true }), sub()))
    expect(row.regular_ds_count).toBe(16)
    expect(row.pool_split).toBeUndefined()
  })
  it('a second pool (supervisor cluster) whose sub row is missing shows NO split, never the whole total on its main', () => {
    const d2 = byId(det('m', 'Cyber Park', '4:1'), det('s', 'Cyber Park ADHOC', '4:1'), det('m2', 'Other Main', '4:1'))
    const m2 = mainRow('m2', { pool_reg_ds: 8, pool_reg_ns: 8, regular_ds_count: 8, regular_ns_count: 8, pool_member_count: 2 })
    const row = aggregateClusterRow(cluster(['m', 's', 'm2'], '4:1'), d2, snaps(main(), sub(), m2))
    expect(row.pool_split).toBeUndefined()
  })
  it('two pools whose errors offset (6 vs 8 and 10 vs 8) show NO split although the cluster sums match', () => {
    const d2 = byId(det('m', 'A', '4:1'), det('s', 'A sub', '4:1'), det('m2', 'B', '4:1'), det('s2', 'B sub', '4:1'))
    const rows = snaps(
      mainRow('m', { pool_reg_ds: 8, pool_reg_ns: 8, regular_ds_count: 3, regular_ns_count: 4 }), subRow('s', 'm', { regular_ds_count: 3, regular_ns_count: 4 }),
      mainRow('m2', { pool_reg_ds: 8, pool_reg_ns: 8, regular_ds_count: 5, regular_ns_count: 4 }), subRow('s2', 'm2', { regular_ds_count: 5, regular_ns_count: 4 }),
    )
    const row = aggregateClusterRow(cluster(['m', 's', 'm2', 's2'], '4:1'), d2, rows)
    expect(row.regular_ds_count).toBe(16)
    expect(row.pool_split).toBeUndefined()
  })
  it('legacy rows and a stamped pool with no sub show NO split', () => {
    expect(aggregateClusterRow(cluster(['L'], '5:1'), dets, snaps(snapRow('L', { regular_ds_count: 3 }))).pool_split).toBeUndefined()
    const alone = aggregateClusterRow(cluster(['m'], '4:1'), dets, snaps(main({ pool_member_count: 1, pool_reg_ds: 8, pool_reg_ns: 8 })))
    expect(alone.pool_split).toBeUndefined()
  })
  it('a supervisor cluster with an extra legacy store lists that store too, and the sum still matches the row', () => {
    const legacy = snapRow('L', { regular_ds_count: 3, regular_ns_count: 0 })
    const row = aggregateClusterRow(cluster(['L', 'm', 's'], '4:1'), dets, snaps(main(), sub(), legacy))
    expect(row.regular_ds_count).toBe(19)
    expect(row.pool_split?.map((p) => [p.name, p.ds, p.ns])).toEqual([['Cyber Park', 8, 8], ['Cyber Park ADHOC', 8, 8], ['Legacy', 3, 0]])
  })
})
