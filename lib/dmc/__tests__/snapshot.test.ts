import { describe, it, expect, vi } from 'vitest'
import { toDmcSnapshot, fromDmcSnapshot, propsForStoredDoc } from '../snapshot'
import type { DmcPdfProps } from '../pdf/DmcPdf'

const props = {
  title: 'Planet Sports Detachment Manhour Chart (PAYROLL)', rev: 'REV 00-03-20',
  branchName: 'PS Alpha', storeGroup: '22 (Iloilo)', cluster: 'Iloilo',
  periodCode: '2026-09B', periodStartLabel: 'Sep 16, 2026', periodEndLabel: 'Sep 30, 2026',
  dates: ['2026-09-16', '2026-09-17'],
  // a real guard row: byDate carries a scheduled day-off as null (JSON keeps null, drops undefined)
  guards: [{ guardId: 'g1', guardCode: 'G-001', last: 'Cruz', first: 'Ana', mi: 'B', shift: 'DS', byDate: { '2026-09-16': 12, '2026-09-17': null }, reg: 8, ot: 4, total: 12 }],
  dailyTotals: { '2026-09-16': 12 }, preparedBy: 'A', reviewedBy: 'B', approvedBy: '',
} as unknown as DmcPdfProps

describe('DMC snapshot (decision D5 / extra E9)', () => {
  it('round-trips through JSON (what jsonb stores)', () => {
    expect(fromDmcSnapshot(JSON.parse(JSON.stringify(toDmcSnapshot(props))))).toEqual(props)
  })
  it('NULL, unknown version and malformed rows are not snapshots', () => {
    expect(fromDmcSnapshot(null)).toBeNull()
    expect(fromDmcSnapshot({ v: 2, props })).toBeNull()
    expect(fromDmcSnapshot({ v: 1, props: { title: 'x' } })).toBeNull()
  })
  it('dailyTotals must be a record: an array or a missing dailyTotals is not a snapshot', () => {
    expect(fromDmcSnapshot({ v: 1, props: { ...props, dailyTotals: [] } })).toBeNull()
    const { dailyTotals: _omit, ...noTotals } = props
    expect(fromDmcSnapshot({ v: 1, props: noTotals })).toBeNull()
  })
  it('an unreadable non-null snapshot logs at error level and still renders live', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const live = vi.fn(async () => props)
    expect((await propsForStoredDoc({ v: 1, props: 'junk' }, live)).source).toBe('live')
    expect(err).toHaveBeenCalledTimes(1)
    err.mockRestore()
  })
  it('a stored snapshot wins: signing never re-reads live data (rename after generate keeps the old label)', async () => {
    const live = vi.fn(async () => ({ ...props, storeGroup: '22 (Renamed)' }))
    const r = await propsForStoredDoc(toDmcSnapshot(props), live)
    expect(r).toEqual({ props, source: 'snapshot' })
    expect(live).not.toHaveBeenCalled()
  })
  it('an ungrouped snapshot ("") is still a snapshot', async () => {
    const live = vi.fn(async () => props)
    const r = await propsForStoredDoc(toDmcSnapshot({ ...props, storeGroup: '' }), live)
    expect(r.props.storeGroup).toBe('')
    expect(live).not.toHaveBeenCalled()
  })
  it('legacy rows (NULL) and malformed snapshots fall back to the live render', async () => {
    const live = vi.fn(async () => props)
    expect((await propsForStoredDoc(null, live)).source).toBe('live')
    expect((await propsForStoredDoc({ v: 1, props: 'junk' }, live)).source).toBe('live')
    expect(live).toHaveBeenCalledTimes(2)
  })
  it('a mixed bundle keeps frozen sheets frozen and renders legacy sheets live', async () => {
    const live = vi.fn(async () => ({ ...props, storeGroup: 'live' }))
    const rows = [toDmcSnapshot(props), null]
    const out = await Promise.all(rows.map((raw) => propsForStoredDoc(raw, live)))
    expect(out.map((o) => o.props.storeGroup)).toEqual(['22 (Iloilo)', 'live'])
  })
})
