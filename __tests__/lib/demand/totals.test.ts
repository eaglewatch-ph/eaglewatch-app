import { describe, it, expect } from 'vitest'
import { aggregateClusterRow, sectionTotals } from '@/lib/demand/totals'
import type { Cluster, DemandSnapshotRow, DetachmentRef } from '@/lib/demand/types'
import { NO_POOL } from '@/lib/demand/__tests__/snapshot-row-factory'

const baseSnap = (overrides: Partial<DemandSnapshotRow> = {}): DemandSnapshotRow => ({
  detachment_id: 'd1',
  snapshot_date: '2026-05-04',
  actual_gds: 0,
  on_duty_count: 0,
  augment_count: 0,
  excess_resign: 0,
  req_reg_gds: 0,
  req_reliever_4_1: 0,
  req_reliever_6_1: 0,
  gd_dow_reductions: 0,
  actual_reliever: 0,
  actual_mddbdo: null,
  top_streak_guard_id: null,
  top_streak_days: null,
  status_int: 0, status_ojt: 0, status_trg: 0, status_201: 0,
  status_susp: 0, status_rtb: 0,
  status_sus_rtb: 0, status_sl: 0, status_el: 0, status_vl: 0,
  remarks: null,
  // Demand Chart revision (2026-05-05) fields
  regular_ds_count: 0, regular_ns_count: 0,
  augment_ds_count: 0, augment_ns_count: 0,
  required_relievers_count: null, theoretical_mddbdo: null,
  status_ptry_mtry: 0, status_awol: 0, status_other: 0,
  tag_pending_resignation: 0, tag_transfer_request: 0, tag_incomplete: 0,
  tag_expired_201_nbi: 0, tag_expired_201_police: 0,
  tag_expired_201_brgy: 0, tag_expired_201_combined: 0,
  ...NO_POOL,
  ...overrides,
})

const det = (id: string, name: string, ratio: '4:1' | '5:1' | '6:1' = '5:1'): DetachmentRef =>
  ({ id, name, area: 'NCR', reliever_ratio: ratio })

const cl = (overrides: Partial<Cluster> & Pick<Cluster, 'key' | 'detachmentIds' | 'label' | 'area'>): Cluster => ({
  saEmployeeId: null,
  clientNames: [],
  workRestRatio: null,
  ...overrides,
})

describe('aggregateClusterRow', () => {
  it('sums numeric columns across cluster members', () => {
    const cluster = cl({ key: 'sa:s1', detachmentIds: ['d1', 'd2'], label: 'A / B', area: 'NCR' })
    const detachmentsById = new Map([
      ['d1', det('d1', 'A')],
      ['d2', det('d2', 'B')],
    ])
    const snapshotsById = new Map([
      ['d1', baseSnap({ detachment_id: 'd1', actual_gds: 5, req_reg_gds: 6, status_sl: 1 })],
      ['d2', baseSnap({ detachment_id: 'd2', actual_gds: 3, req_reg_gds: 4, status_sl: 2 })],
    ])
    const row = aggregateClusterRow(cluster, detachmentsById, snapshotsById)
    expect(row.actual_gds).toBe(8)
    expect(row.req_reg_gds).toBe(10)
    expect(row.status_sl).toBe(3)
  })

  it('takes max for actual_mddbdo, ignoring nulls', () => {
    const cluster = cl({ key: 'k', detachmentIds: ['d1', 'd2'], label: 'A / B', area: 'NCR' })
    const detachmentsById = new Map([['d1', det('d1', 'A')], ['d2', det('d2', 'B')]])
    const snapshotsById = new Map([
      ['d1', baseSnap({ detachment_id: 'd1', actual_mddbdo: null })],
      ['d2', baseSnap({ detachment_id: 'd2', actual_mddbdo: 12 })],
    ])
    const row = aggregateClusterRow(cluster, detachmentsById, snapshotsById)
    expect(row.actual_mddbdo).toBe(12)
  })

  it('returns null mddbdo when all members are null', () => {
    const cluster = cl({ key: 'k', detachmentIds: ['d1'], label: 'A', area: 'NCR' })
    const detachmentsById = new Map([['d1', det('d1', 'A')]])
    const snapshotsById = new Map([['d1', baseSnap({ detachment_id: 'd1', actual_mddbdo: null })]])
    const row = aggregateClusterRow(cluster, detachmentsById, snapshotsById)
    expect(row.actual_mddbdo).toBeNull()
  })

  it('picks the guard with the highest streak across cluster', () => {
    const cluster = cl({ key: 'k', detachmentIds: ['d1', 'd2'], label: 'A / B', area: 'NCR' })
    const detachmentsById = new Map([['d1', det('d1', 'A')], ['d2', det('d2', 'B')]])
    const snapshotsById = new Map([
      ['d1', baseSnap({ detachment_id: 'd1', top_streak_guard_id: 'g1', top_streak_days: 7 })],
      ['d2', baseSnap({ detachment_id: 'd2', top_streak_guard_id: 'g2', top_streak_days: 12 })],
    ])
    const row = aggregateClusterRow(cluster, detachmentsById, snapshotsById)
    expect(row.top_streak_guard_id).toBe('g2')
    expect(row.top_streak_days).toBe(12)
  })

  it('takes remarks from first member alphabetically', () => {
    const cluster = cl({ key: 'k', detachmentIds: ['d1', 'd2'], label: 'A / B', area: 'NCR' })
    const detachmentsById = new Map([['d1', det('d1', 'B')], ['d2', det('d2', 'A')]])
    const snapshotsById = new Map([
      ['d1', baseSnap({ detachment_id: 'd1', remarks: 'second' })],
      ['d2', baseSnap({ detachment_id: 'd2', remarks: 'first' })],
    ])
    const row = aggregateClusterRow(cluster, detachmentsById, snapshotsById)
    expect(row.remarks).toBe('first')
  })

  it('computes derived columns: lacking, %, gross, net', () => {
    const cluster = cl({ key: 'k', detachmentIds: ['d1'], label: 'A', area: 'NCR' })
    const detachmentsById = new Map([['d1', det('d1', 'A', '6:1')]])
    const snapshotsById = new Map([
      ['d1', baseSnap({
        detachment_id: 'd1',
        actual_reliever: 2,
        req_reliever_4_1: 5,
        req_reliever_6_1: 4,
        status_trg: 1,
      })],
    ])
    const row = aggregateClusterRow(cluster, detachmentsById, snapshotsById)
    expect(row.lacking_4_1).toBe(3)
    expect(row.lacking_6_1).toBe(2)
    expect(row.pct_lacking_6_1).toBe(50)        // 2/4 * 100
    expect(row.gross_req_reliever).toBe(2)      // 6:1 ratio = lacking_6_1
    expect(row.net_req_reliever).toBe(1)        // gross - status_trg
  })

  it('handles req_reliever_6_1 = 0 by setting pct_lacking_6_1 to null', () => {
    const cluster = cl({ key: 'k', detachmentIds: ['d1'], label: 'A', area: 'NCR' })
    const detachmentsById = new Map([['d1', det('d1', 'A')]])
    const snapshotsById = new Map([['d1', baseSnap({ detachment_id: 'd1', req_reliever_6_1: 0 })]])
    const row = aggregateClusterRow(cluster, detachmentsById, snapshotsById)
    expect(row.pct_lacking_6_1).toBeNull()
  })

  it('uses req_reg_gds / 5 for 5:1 detachments in gross calculation', () => {
    const cluster = cl({ key: 'k', detachmentIds: ['d1'], label: 'A', area: 'NCR' })
    const detachmentsById = new Map([['d1', det('d1', 'A', '5:1')]])
    const snapshotsById = new Map([
      ['d1', baseSnap({
        detachment_id: 'd1',
        req_reg_gds: 25,           // 25 / 5 = 5 required relievers at 5:1
        actual_reliever: 2,
      })],
    ])
    const row = aggregateClusterRow(cluster, detachmentsById, snapshotsById)
    expect(row.gross_req_reliever).toBe(3)  // 5 - 2 = 3
  })
})

describe('sectionTotals', () => {
  it('returns weighted average for pct_lacking_6_1, sum for everything else', () => {
    const rows = [
      { actual_gds: 10, req_reliever_6_1: 4, lacking_6_1: 2 },
      { actual_gds: 20, req_reliever_6_1: 6, lacking_6_1: 3 },
    ]
    const total = sectionTotals(rows as any)
    expect(total.actual_gds).toBe(30)
    expect(total.pct_lacking_6_1).toBeCloseTo(50)  // (2+3)/(4+6)*100
  })

  it('null pct when total req_reliever_6_1 is 0', () => {
    const rows = [{ actual_gds: 10, req_reliever_6_1: 0, lacking_6_1: 0 }]
    const total = sectionTotals(rows as any)
    expect(total.pct_lacking_6_1).toBeNull()
  })
})
