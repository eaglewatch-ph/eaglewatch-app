import { describe, it, expect } from 'vitest'
import type { DayVisit } from '@/lib/sa-payroll/day-fingerprint'
import { auditMark, buildDayPrintModel, CHECK_COLUMNS } from '@/lib/sa-payroll/day-print-model'
import { formatPhtTimeIso } from '@/lib/datetime/pht'

const IDS: Record<string, string> = { 'McDo Alpha': 'd1', 'McDo Beta': 'd2' }
const visit = (id: string, store: string | null, arrivedAt: string | null, over: Partial<DayVisit> = {}): DayVisit => ({
  source: 'sp_mcdo', id, workDate: '2026-11-03', storeId: store === null ? null : (IDS[store] ?? `dx-${store}`), storeName: store, guardName: 'Guard G', arrivedAt, departedAt: null,
  travelMins: 12, spentMins: 30, checks: {}, ratings: {}, findings: null, label: null, ...over,
})
const STORES = [{ detachmentId: 'd1', name: 'McDo Alpha' }, { detachmentId: 'd2', name: 'McDo Beta' }]
const UNIFORM = CHECK_COLUMNS[0], LOGBOOK = CHECK_COLUMNS[1], CP = CHECK_COLUMNS[2], PATH = CHECK_COLUMNS[3]

describe('auditMark', () => {
  it('C when checked true, V when any check is false, the rating when there is no check, blank otherwise', () => {
    expect(auditMark({ checks: { logbookRecording: true }, ratings: {} }, LOGBOOK)).toBe('C')
    expect(auditMark({ checks: { noUniformDeviations: true, uniformHaircut: false }, ratings: {} }, UNIFORM)).toBe('V')
    expect(auditMark({ checks: {}, ratings: { logbook: 4 } }, LOGBOOK)).toBe('4')
    expect(auditMark({ checks: { cellphonePolicy: null }, ratings: {} }, CP)).toBe('')
    expect(auditMark({ checks: { travelPathSigned: false }, ratings: {} }, PATH)).toBe('V')
  })
  it('a true check beats a present rating (C over 4), and a false check beats it too (V over 4)', () => {
    expect(auditMark({ checks: { logbookRecording: true }, ratings: { logbook: 4 } }, LOGBOOK)).toBe('C')
    expect(auditMark({ checks: { logbookRecording: false }, ratings: { logbook: 4 } }, LOGBOOK)).toBe('V')
  })
})
describe('buildDayPrintModel', () => {
  const model = (visits: DayVisit[], reviewers: { name: string; time: string }[] | null = []) =>
    buildDayPrintModel({ saName: 'Maria Cruz', workDate: '2026-11-03', stores: STORES, visits, reviewers })

  it('lists visits in time order, then assigned stores that were not visited', () => {
    const m = model([visit('v2', 'McDo Alpha', '2026-11-03T03:00:00.000Z'), visit('v1', 'Elsewhere', '2026-11-03T01:00:00.000Z')])
    expect(m.rows.map((r) => [r.store, r.planned])).toEqual([['Elsewhere', 'Outside'], ['McDo Alpha', 'Yes'], ['McDo Beta', 'Not visited']])
    expect(m.rows[0].arrived).toBe(formatPhtTimeIso('2026-11-03T01:00:00.000Z'))
    expect(m.rows[0]).toMatchObject({ travel: '12', inside: '30', guard: 'Guard G' })
    expect(m.rows[2]).toMatchObject({ arrived: '', departed: '', travel: '', inside: '', guard: '', findings: '', marks: ['', '', '', ''] })
  })
  it('only inspections appear on the form', () => {
    const m = model([visit('a', 'McDo Alpha', null, { source: 'other_activity' }), visit('s', 'McDo Alpha', null, { source: 'soundoff' })])
    expect(m.rows.map((r) => r.planned)).toEqual(['Not visited', 'Not visited'])
    expect(m.totals).toMatchObject({ storesVisited: 0, inspections: 0, minutesByBranch: [], minutesBySource: [] })
  })
  it('totals: distinct stores visited (by id), inspections, minutes PER BRANCH (repeat visits summed), source totals as extra', () => {
    const m = model([
      visit('1', 'McDo Alpha', '2026-11-03T01:00:00.000Z', { spentMins: 30 }),
      visit('2', 'McDo Alpha', '2026-11-03T02:00:00.000Z', { spentMins: 20 }),
      visit('3', 'McDo Beta', '2026-11-03T03:00:00.000Z', { source: 'det_ps', spentMins: 15 }),
    ])
    expect(m.totals).toEqual({
      storesVisited: 2, inspections: 3,
      minutesByBranch: [{ storeId: 'd1', name: 'McDo Alpha', visits: 2, mins: 50 }, { storeId: 'd2', name: 'McDo Beta', visits: 1, mins: 15 }],
      minutesBySource: [{ label: 'McDo SP', mins: 50 }, { label: 'Planet Sports DET', mins: 15 }],
    })
  })
  it('TWO McDo BRANCHES visited for 20 and 40 minutes give two branch lines (not one "McDo SP: 60"); the source total is only extra', () => {
    const m = model([
      visit('1', 'McDo Alpha', '2026-11-03T01:00:00.000Z', { spentMins: 20 }),
      visit('2', 'McDo Beta', '2026-11-03T02:00:00.000Z', { spentMins: 40 }),
    ])
    expect(m.totals.minutesByBranch).toEqual([{ storeId: 'd1', name: 'McDo Alpha', visits: 1, mins: 20 }, { storeId: 'd2', name: 'McDo Beta', visits: 1, mins: 40 }])
    expect(m.totals.minutesBySource).toEqual([{ label: 'McDo SP', mins: 60 }])
  })
  it('same-NAME branches with different ids stay separate, and a namesake that is not assigned prints "Outside"', () => {
    const m = buildDayPrintModel({ saName: 'SA', workDate: '2026-11-03', stores: [{ detachmentId: 'd1', name: 'McDo Alpha' }], reviewers: [],
      visits: [visit('1', 'McDo Alpha', null, { storeId: 'dz', spentMins: 10 }), visit('2', 'McDo Alpha', null, { storeId: 'd1', spentMins: 5 })] })
    expect(m.totals.minutesByBranch.map((b) => [b.storeId, b.mins])).toEqual([['d1', 5], ['dz', 10]])
    expect(m.rows.map((r) => r.planned).sort()).toEqual(['Outside', 'Yes'])
  })
  it('a visit with no store id prints "Outside", is one "Unknown store" branch line, and does not count as a store visited', () => {
    const m = model([
      visit('u', null, '2026-11-03T01:00:00.000Z', { spentMins: null }),
      visit('a', 'McDo Alpha', '2026-11-03T02:00:00.000Z', { spentMins: 10 }),
    ])
    expect(m.rows[0]).toMatchObject({ store: 'Unnamed store', planned: 'Outside', inside: '' })
    expect(m.totals.minutesByBranch).toEqual([
      { storeId: 'd1', name: 'McDo Alpha', visits: 1, mins: 10 },
      { storeId: null, name: 'Unknown store', visits: 1, mins: 0 },
    ])
    expect(m.totals).toMatchObject({ storesVisited: 1, inspections: 2 })
  })
  it('carries findings, the audit marks and the weekday; passes reviewers through (null stays null)', () => {
    const m = model([visit('1', 'McDo Alpha', null, { findings: 'All in order', checks: { travelPathSigned: true, logbookRecording: false } })], null)
    expect(m.rows[0].findings).toBe('All in order')
    expect(m.checkLabels).toEqual(['Uniform', 'Logbook', 'CP', 'Travel Path'])
    expect(m.rows[0].marks).toEqual(['', 'V', '', 'C'])
    expect(m.weekday).toBe('Tuesday')
    expect(m.reviewers).toBeNull()
  })
})
