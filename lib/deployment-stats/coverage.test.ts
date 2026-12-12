// lib/deployment-stats/coverage.test.ts
import { describe, expect, it } from 'vitest'
import { IMPORT_FED_METRICS } from './covered'
import {
  closedDimsFor, dimLabel, IMPORT_SPREAD_COVERAGE_LINE, METRIC_COVERAGE, ZERO_FLOOR_DAY,
} from './coverage'

describe('dimLabel — barracks_occupancy', () => {
  it.each([
    ['room_1234_ds', 'Rooms 1–4 — day shift'],
    ['room_1234_ns', 'Rooms 1–4 — night shift'],
    ['room_1567_ds', 'Rooms 1, 5–7 — day shift'],
    ['room_1567_ns', 'Rooms 1, 5–7 — night shift'],
  ])('labels the sheet-era room key %s', (dim, label) => {
    expect(dimLabel('barracks_occupancy', dim)).toBe(label)
  })

  it('falls back to the raw dim for a free-form manual room', () => {
    expect(dimLabel('barracks_occupancy', 'Room 2A')).toBe('Room 2A')
    expect(dimLabel('barracks_occupancy', 'room_1234_xx')).toBe('room_1234_xx')
  })
})

describe('weekly-import notes (2026-10-30)', () => {
  // A5 (2026-11-04): the import moves to twice a week — nothing the registry renders (Data Coverage panel, caveat
  // popovers, chart tooltips) may name a cadence.
  it('no source, note or label names the import as weekly (cadence-neutral wording)', () => {
    expect(JSON.stringify(METRIC_COVERAGE)).not.toMatch(/weekly/i)
  })

  const zeroFloorMetrics = [
    'resigned', 'dismissed', 'awol_notice', 'suspension', 'under_investigation', 'deceased', 'backout',
    'movement_in', 'movement_out', 'status_change_unfiled', 'accessibility_filed', 'loans_started', 'loans_returned',
  ] as const

  it.each(zeroFloorMetrics)('%s says quiet days are 0 from the floor and earlier ones stay blank', (key) => {
    const note = METRIC_COVERAGE[key].note ?? ''
    expect(note).toContain(ZERO_FLOOR_DAY)
    expect(note).toMatch(/counts as (a real )?0/)
    expect(note).toMatch(/earlier (quiet )?days? .*blank/)
  })

  it.each(['loans_started', 'loans_returned'] as const)('%s is an app-only daily total that is exact from the first loan (the zero floor only decides blank vs 0)', (key) => {
    const c = METRIC_COVERAGE[key]
    expect(c).toMatchObject({ quality: 'full', appStart: '2026-06-03', reliableFrom: '2026-06-03', sheetEnd: null, dimLabels: { total: 'Total' } })
    // a loan is not a movement in or out, a loan from leave is ALSO in Movement in, the two are never added
    expect(c.note).toContain('not a movement in or out')
    expect(c.note).toContain('also counted in Movement in')
    expect(c.note).toContain('never add')
    expect(c.note).toMatch(/cancelled|withdrawn/)
    expect(c.note).toMatch(/needs.review/i)
    expect(closedDimsFor(key)).toEqual([])
  })

  it('the loan figures are not import-fed, so no awaiting-import logic ever applies to them', () => {
    expect(IMPORT_FED_METRICS.has('loans_started')).toBe(false)
    expect(IMPORT_FED_METRICS.has('loans_returned')).toBe(false)
  })

  it('the zero floor matches the SQL constant (_deployment_stat_zero_floor)', () => {
    expect(ZERO_FLOOR_DAY).toBe('2026-08-13')
  })

  it('movement_in says the import returns ARE counted, as ≈, and overlap the unfiled row', () => {
    const note = METRIC_COVERAGE.movement_in.note ?? ''
    expect(note).toContain('ARE counted here, as ≈')
    expect(note).toContain('never add the two')
    expect(note).not.toContain('is not a movement in')
    expect(METRIC_COVERAGE.status_change_unfiled.note).toContain('never add the two')
  })

  it('exits are described as never spread', () => {
    for (const key of ['resigned', 'dismissed', 'deceased', 'backout'] as const) {
      expect(METRIC_COVERAGE[key].note).toContain('never spread')
    }
  })

  it('warning no longer claims it computes 0 — the app captures none and writes no rows', () => {
    const note = METRIC_COVERAGE.warning.note ?? ''
    expect(note).not.toContain('computes 0')
    expect(note).toContain('writes no rows at all')
  })

  it('the panel line names the floor, the spreading, ≈ and awaiting days', () => {
    expect(IMPORT_SPREAD_COVERAGE_LINE).toContain(ZERO_FLOOR_DAY)
    expect(IMPORT_SPREAD_COVERAGE_LINE).toContain('spread evenly')
    expect(IMPORT_SPREAD_COVERAGE_LINE).toContain('≈')
    expect(IMPORT_SPREAD_COVERAGE_LINE).toContain('awaiting')
    expect(IMPORT_SPREAD_COVERAGE_LINE).toContain('day its roster sheet was exported')
  })
})

describe('closed dims map to named groups (2026-10-30)', () => {
  // sumDimsToGroups folds a dim that is in no group into 'other'. The movement charts draw named
  // groups, so a closed dim (the ones the weekly import and the app file) landing in 'other' would
  // hide a real movement in the catch-all — and a group name appearing twice would double it.
  it.each(['movement_in', 'movement_out'] as const)('every closed dim of %s sits in exactly one named group', (key) => {
    const groups = METRIC_COVERAGE[key].dimGroups ?? {}
    const groupsOf = (dim: string) => Object.entries(groups).filter(([, dims]) => dims.includes(dim)).map(([g]) => g)
    expect(Object.keys(groups).length).toBeGreaterThan(0)
    const closed = closedDimsFor(key)
    expect(closed.length).toBeGreaterThan(0)
    const unmapped = closed.filter((d) => groupsOf(d).length === 0)
    const doubled = closed.filter((d) => groupsOf(d).length > 1)
    expect({ unmapped, doubled }).toEqual({ unmapped: [], doubled: [] })
    expect(Object.keys(groups)).not.toContain('other')
  })
})
