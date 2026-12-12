import { describe, it, expect } from 'vitest'
import { pickMissingDays, liveDeployedTotal, pooledDeployedByDay } from '../idof-kpi-snapshot'

describe('pickMissingDays', () => {
  it('returns the full lookback when nothing exists (oldest first), excluding today', () => {
    const days = pickMissingDays(new Set(), '2026-06-10', 5)
    expect(days).toEqual(['2026-06-05', '2026-06-06', '2026-06-07', '2026-06-08', '2026-06-09'])
  })
  it('skips days that already have a row', () => {
    const days = pickMissingDays(new Set(['2026-06-08', '2026-06-09']), '2026-06-10', 5)
    expect(days).toEqual(['2026-06-05', '2026-06-06', '2026-06-07'])
  })
  it('handles month boundaries', () => {
    expect(pickMissingDays(new Set(), '2026-06-02', 3)).toEqual(['2026-05-30', '2026-05-31', '2026-06-01'])
  })
})

const staff = (id: string, detachment_id: string | null, employee_type: string, status: string) => ({ id, detachment_id, employee_type, status })

describe('liveDeployedTotal — the one on-duty rule', () => {
  const active = new Set(['d1', 'd2', 'office'])
  const opts = { overdueIds: new Set(['g-overdue']), mainOfficeId: 'office' }
  it('counts guards and supervisors on duty / borrowed; overdue guards, client-site SAs and office staff do not count', () => {
    const rows = [
      staff('g1', 'd1', 'guard', 'on_duty'), staff('g2', 'd1', 'guard', 'borrowed'), staff('s1', 'd2', 'supervisor', 'on_duty'),
      staff('g-overdue', 'd1', 'guard', 'on_duty'),          // overdue -> not on duty
      staff('sa1', 'd1', 'sa', 'on_duty'),                   // SA at a client site -> no
      staff('sa2', 'office', 'sa', 'on_duty'),               // SA at the main office -> yes
      staff('o1', 'd1', 'office_staff', 'on_duty'),          // office staff -> never
    ]
    expect(liveDeployedTotal(rows, active, opts)).toBe(4)
  })
  it('ignores employees at detachments that are not active, or at none (same scope as Authorized)', () => {
    expect(liveDeployedTotal([staff('g1', 'gone', 'guard', 'on_duty'), staff('g2', null, 'guard', 'on_duty')], active, opts)).toBe(0)
  })
  it('with no main office marked, SAs count nowhere', () => {
    expect(liveDeployedTotal([staff('sa2', 'office', 'sa', 'on_duty')], active, { ...opts, mainOfficeId: null })).toBe(0)
  })
})

describe('pooledDeployedByDay — backfill from demand snapshots', () => {
  const row = (snapshot_date: string, detachment_id: string, pool_detachment_id: string | null, pool_on_duty: number | null) =>
    ({ snapshot_date, detachment_id, pool_detachment_id, pool_on_duty })
  it('sums each pool ONCE: the stamped main row carries it, a sub row (pointing at its main) adds nothing', () => {
    const m = pooledDeployedByDay([
      row('2026-10-14', 'main', 'main', 7), row('2026-10-14', 'sub', 'main', 3), row('2026-10-14', 'solo', 'solo', 2),
    ])
    expect(m.get('2026-10-14')).toBe(9)
  })
  it('omits a day that has any legacy (un-stamped) row, so it stays NULL rather than mixing two rules', () => {
    const m = pooledDeployedByDay([row('2026-10-01', 'a', null, null), row('2026-10-01', 'b', 'b', 4), row('2026-10-02', 'c', 'c', 5)])
    expect(m.has('2026-10-01')).toBe(false)
    expect(m.get('2026-10-02')).toBe(5)
  })
  it('a stamped main with a NULL pool_on_duty counts as 0 (as readSnapshotAtom does)', () => {
    expect(pooledDeployedByDay([row('2026-10-14', 'm', 'm', null)]).get('2026-10-14')).toBe(0)
  })
})
