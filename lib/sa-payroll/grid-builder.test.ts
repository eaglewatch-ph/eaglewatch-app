import { describe, it, expect, vi, beforeEach } from 'vitest'

// The builder paints cells from the ledger loader's raw rows. Stub the loader
// (keep `clientToBucket`) so these tests exercise ONLY the cell/link building.
vi.mock('./ledger-loader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ledger-loader')>()
  return { ...actual, loadSaPayrollLedger: vi.fn() }
})

import { loadSaPayrollLedger } from './ledger-loader'
import { buildSAPayrollGrid, type Cell } from './grid-builder'

const BASE = '/dashboard/reports/securityassistant'
const mcdo = { name: 'MCDO ALPHA', clients: { name: 'McDonalds' } }
const ps = { name: 'PS BETA', clients: { name: 'Planet Sports' } }

type Rows = {
  sp: any[]; det: any[]; other: any[]; incidents: any[]; soundoffs: any[]
}
const EMPTY: Rows = { sp: [], det: [], other: [], incidents: [], soundoffs: [] }

function stub(rows: Partial<Rows>) {
  vi.mocked(loadSaPayrollLedger).mockResolvedValue({
    summary: { duties: [], openDuties: [], dayOffs: [], coverUps: [], activities: [], totals: {} },
    settings: {},
    rows: { ...EMPTY, ...rows },
  } as any)
}

async function build() {
  return buildSAPayrollGrid({} as any, {
    saId: 'sa-1', startDate: '2026-05-04', endDate: '2026-05-06', dmcId: null,
  })
}

// PHT = UTC+8, so 2026-05-04T10:07Z is 18:07 PHT.
describe('buildSAPayrollGrid — per-record source URLs', () => {
  beforeEach(() => vi.clearAllMocks())

  it('sound-off cells link to soundoff/<id>, not the viewer\'s own list', async () => {
    stub({
      soundoffs: [
        { id: 'so-start', submitted_at: '2026-05-04T00:12:00Z', status: 'ok', type: 'start', shift: 'DS' },
        { id: 'so-end', submitted_at: '2026-05-04T10:30:00Z', status: 'ok', type: 'end', shift: 'DS' },
      ],
    })
    const g = await build()
    expect(g.cells['2026-05-04']['08:00']).toMatchObject({
      label: 'Sound-off-Start', sourceUrl: `${BASE}/soundoff/so-start`,
    })
    expect(g.cells['2026-05-04']['18:00']).toMatchObject({
      label: 'Sound-off-End', sourceUrl: `${BASE}/soundoff/so-end`,
    })
  })

  it('day-off sound-off cells link to that sound-off record', async () => {
    stub({
      soundoffs: [{ id: 'so-off', submitted_at: '2026-05-05T16:30:00Z', status: 'day_off', type: 'start', shift: null }],
    })
    const g = await build()
    const cell = g.cells['2026-05-06']['09:00']!
    expect(cell.source).toBe('dayoff')
    expect(cell.sourceUrl).toBe(`${BASE}/soundoff/so-off`)
  })

  it('two day-off rows on one day do not stack an extra on every hour — first record wins', async () => {
    stub({
      soundoffs: [
        { id: 'off-1', submitted_at: '2026-05-05T16:30:00Z', status: 'day_off', type: 'start', shift: null },
        { id: 'off-2', submitted_at: '2026-05-05T17:30:00Z', status: 'day_off', type: 'start', shift: null },
      ],
    })
    const g = await build()
    for (const h of g.hours) {
      const c = g.cells['2026-05-06'][h]!
      expect(c.extra ?? null).toBeNull()
      expect(c.sourceUrl).toBe(`${BASE}/soundoff/off-1`)
    }
  })

  it('other activity links to inspection/other/<id> on every hour it covers', async () => {
    stub({
      other: [{
        id: 'oa-1', activity_date: '2026-05-04', end_date: null,
        time_in: '13:00:00', time_out: '14:00:00', category: 'cctv_review', detachment_id: null, detachments: null,
      }],
    })
    const g = await build()
    for (const h of ['13:00', '14:00']) {
      expect(g.cells['2026-05-04'][h]).toMatchObject({
        source: 'other_activity', sourceUrl: `${BASE}/inspection/other/oa-1`,
      })
    }
  })

  it('SP inspections route McDo vs Planet Sports to the right detail page', async () => {
    stub({
      sp: [
        { id: 'sp-m', submitted_at: '2026-05-04T04:00:00Z', time_spent_mins: 60, detachments: mcdo, _client: 'mcdo' },
        { id: 'sp-p', submitted_at: '2026-05-05T04:00:00Z', time_spent_mins: 60, detachments: ps, _client: 'ps' },
      ],
    })
    const g = await build()
    expect(g.cells['2026-05-04']['12:00']!.sourceUrl).toBe(`${BASE}/mcdonalds/inspection/sp-m`)
    expect(g.cells['2026-05-05']['12:00']!.sourceUrl).toBe(`${BASE}/planet-sports/inspection/sp-p`)
  })

  it('DET inspections route McDo vs Planet Sports to the right detail page', async () => {
    stub({
      det: [
        { id: 'det-m', visit_date: '2026-05-04', end_date: '2026-05-04', time_in: '10:00:00', time_out: '11:00:00', detachments: mcdo, _client: 'mcdo' },
        { id: 'det-p', visit_date: '2026-05-05', end_date: '2026-05-05', time_in: '11:00:00', time_out: '12:00:00', detachments: ps, _client: 'ps' },
      ],
    })
    const g = await build()
    expect(g.cells['2026-05-04']['10:00']!.sourceUrl).toBe(`${BASE}/inspection/det/det-m`)
    expect(g.cells['2026-05-05']['11:00']!.sourceUrl).toBe(`${BASE}/planet-sports/inspection/det/det-p`)
  })

  it('critical incidents keep linking to critical-incident/<id>', async () => {
    stub({
      incidents: [{ id: 'inc-1', incident_date: '2026-05-05T06:00:00Z', detachment_id: 'd1', detachments: mcdo }],
    })
    const g = await build()
    expect(g.cells['2026-05-05']['14:00']!.sourceUrl).toBe(`${BASE}/critical-incident/inc-1`)
  })

  it('the stacked "extra" slot links to its own record', async () => {
    // SP inspection ends 18:07 (covers 17:00 + 18:00); a sound-off end at 18:30
    // shares the 18:00 hour and is demoted to the extra slot.
    stub({
      sp: [{ id: 'sp-m', submitted_at: '2026-05-04T10:07:00Z', time_spent_mins: 60, detachments: mcdo, _client: 'mcdo' }],
      soundoffs: [{ id: 'so-end', submitted_at: '2026-05-04T10:30:00Z', status: 'ok', type: 'end', shift: 'DS' }],
    })
    const g = await build()
    const cell = g.cells['2026-05-04']['18:00'] as NonNullable<Cell>
    expect(cell.sourceUrl).toBe(`${BASE}/mcdonalds/inspection/sp-m`)
    expect(cell.extra?.sourceUrl).toBe(`${BASE}/soundoff/so-end`)
  })

  it('an extra-slot other activity links to its own record', async () => {
    stub({
      other: [{
        id: 'oa-9', activity_date: '2026-05-04', end_date: null,
        time_in: '15:00:00', time_out: '15:30:00', category: 'errand', detachment_id: null, detachments: null,
      }],
      sp: [{ id: 'sp-m', submitted_at: '2026-05-04T07:10:00Z', time_spent_mins: 60, detachments: mcdo, _client: 'mcdo' }],
    })
    const g = await build()
    const cell = g.cells['2026-05-04']['15:00'] as NonNullable<Cell>
    expect(cell.source).toBe('inspection_sp')
    expect(cell.extra?.sourceUrl).toBe(`${BASE}/inspection/other/oa-9`)
  })

  it('two different records with the same label in one hour are both kept (second as extra)', async () => {
    stub({
      det: [
        { id: 'det-1', visit_date: '2026-05-04', end_date: '2026-05-04', time_in: '10:00:00', time_out: '11:00:00', detachments: mcdo, _client: 'mcdo' },
        { id: 'det-2', visit_date: '2026-05-04', end_date: '2026-05-04', time_in: '10:30:00', time_out: '11:30:00', detachments: mcdo, _client: 'mcdo' },
      ],
    })
    const g = await build()
    const cell = g.cells['2026-05-04']['10:00'] as NonNullable<Cell>
    expect(cell.sourceUrl).toBe(`${BASE}/inspection/det/det-1`)
    expect(cell.extra?.sourceUrl).toBe(`${BASE}/inspection/det/det-2`)
  })
})

describe('buildSAPayrollGrid — cell overrides', () => {
  beforeEach(() => vi.clearAllMocks())

  // Two override rows on one cell (stacked before 20261002090100 added the
  // UNIQUE cell key). PostgREST returns them in no particular order; the SA's
  // LATEST edit must be the label, whichever row comes back first.
  function supabaseWithOverrides(rows: any[]) {
    return {
      from: (table: string) => table === 'sa_payroll_cell_overrides'
        ? { select: () => ({ eq: async () => ({ data: rows, error: null }) }) }
        : { select: () => ({ in: async () => ({ data: [], error: null }) }) },
    }
  }
  const ov = (id: string, value: string, editedAt: string) => ({
    id, cell_date: '2026-05-04', cell_hour_start: '09:00:00', override_value: value,
    edited_by: 'u-1', edited_at: editedAt, reason: 'r',
  })

  it.each([
    ['oldest first', [ov('a', 'OLD', '2026-05-04T01:00:00Z'), ov('b', 'NEW', '2026-05-04T02:00:00Z')]],
    ['newest first', [ov('b', 'NEW', '2026-05-04T02:00:00Z'), ov('a', 'OLD', '2026-05-04T01:00:00Z')]],
    ['same instant — higher id wins', [ov('a', 'OLD', '2026-05-04T01:00:00Z'), ov('b', 'NEW', '2026-05-04T01:00:00Z')]],
  ])('the newest edit is the label (%s)', async (_, rows) => {
    stub({})
    const g = await buildSAPayrollGrid(supabaseWithOverrides(rows) as any, {
      saId: 'sa-1', startDate: '2026-05-04', endDate: '2026-05-04', dmcId: 'dmc-1',
    })
    expect(g.cells['2026-05-04']['09:00']).toMatchObject({ label: 'NEW', source: 'override' })
  })
})

describe('buildSAPayrollGrid - dated SP visits (typed span)', () => {
  beforeEach(() => vi.clearAllMocks())
  // Submitted days after the visit, at a time of day that has nothing to do with it.
  const visit = (o: Record<string, unknown>) => ({
    id: 'sp-v', submitted_at: '2026-05-09T13:00:00Z', time_spent_mins: 15, detachments: mcdo, _client: 'mcdo',
    visit_date: '2026-05-04', end_date: '2026-05-04', start_time: '10:00:00', end_time: '11:30:00', ...o,
  })

  it('paints the typed span on the visit date, not the submit time', async () => {
    stub({ sp: [visit({})] })
    const g = await build()
    for (const h of ['10:00', '11:00']) {
      expect(g.cells['2026-05-04'][h]).toMatchObject({ source: 'inspection_sp', sourceUrl: `${BASE}/mcdonalds/inspection/sp-v` })
    }
    expect(g.cells['2026-05-04']['12:00']).toBeNull()
    expect(g.cells['2026-05-09' as never]).toBeUndefined()
    expect((g.cells['2026-05-04']['10:00'] as NonNullable<Cell>).tooltip).toBe(
      'MCDO ALPHA — Inspection (SP)\nStart: 2026-05-04 10:00  ·  End: 2026-05-04 11:30  ·  90 min',
    )
  })

  it('overnight 23:30 -> 01:30 places 23:00 / 00:00 / 01:00 across both dates and the hour range includes midnight', async () => {
    stub({ sp: [visit({ visit_date: '2026-05-04', end_date: '2026-05-05', start_time: '23:30', end_time: '01:30' })] })
    const g = await build()
    expect(g.cells['2026-05-04']['23:00']).toMatchObject({ source: 'inspection_sp' })
    expect(g.cells['2026-05-05']['00:00']).toMatchObject({ source: 'inspection_sp' })
    expect(g.cells['2026-05-05']['01:00']).toMatchObject({ source: 'inspection_sp' })
    expect(g.hours).toEqual(expect.arrayContaining(['00:00', '01:00', '23:00']))
    expect((g.cells['2026-05-05']['00:00'] as NonNullable<Cell>).tooltip).toContain('Start: 2026-05-04 23:30  ·  End: 2026-05-05 01:30  ·  120 min')
  })

  it('an overnight visit that started BEFORE the displayed period shows only its visible-date cells', async () => {
    stub({ sp: [visit({ visit_date: '2026-05-03', end_date: '2026-05-04', start_time: '23:30', end_time: '01:30' })] })
    const g = await build()
    expect(g.cells['2026-05-04']['00:00']).toMatchObject({ source: 'inspection_sp' })
    expect(g.cells['2026-05-04']['01:00']).toMatchObject({ source: 'inspection_sp' })
    expect(g.cells['2026-05-03' as never]).toBeUndefined()
    // 23:00 on the hidden 3rd must not widen the hour window
    expect(g.hours).not.toContain('23:00')
    expect(g.hours).toContain('00:00')
  })

  it('a dated row with an invalid span is not painted (the ledger skips it too)', async () => {
    stub({ sp: [visit({ end_time: null })] })
    const g = await build()
    expect(Object.values(g.cells['2026-05-04']).every((c) => c === null)).toBe(true)
  })

  it('a legacy row (visit_date null) is painted exactly as before: backwards from submit time', async () => {
    stub({ sp: [visit({ visit_date: null, end_date: null, submitted_at: '2026-05-04T10:07:00Z', time_spent_mins: 60 })] })
    const g = await build()
    expect(g.cells['2026-05-04']['18:00']).toMatchObject({ source: 'inspection_sp' })
    expect((g.cells['2026-05-04']['18:00'] as NonNullable<Cell>).tooltip).toBe('MCDO ALPHA — Inspection (SP)\nStart: 17:00  ·  End: 18:07  ·  60 min')
    expect(g.cells['2026-05-04']['10:00']).toBeNull()
  })
})
