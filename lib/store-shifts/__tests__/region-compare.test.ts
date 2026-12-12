import { describe, it, expect } from 'vitest'
import { buildRegionCompareRows } from '../region-compare'

const MCDO_REGIONS = ['NCR', 'Region 3']

const summary = {
  hoursPresent: [12, 10],
  regions: [
    { region: 'NCR', cells: [
      { hours: 12, day: 9, night: 24 }, { hours: 10, day: 18, night: 26 },
    ]},
    { region: 'Region 3', cells: [
      { hours: 12, day: 19, night: 32 }, { hours: 10, day: 16, night: 22 },
    ]},
    { region: 'Combined', cells: [
      { hours: 12, day: 28, night: 56 }, { hours: 10, day: 34, night: 48 },
    ]},
  ],
}

describe('buildRegionCompareRows', () => {
  it('builds one row per hours×shift in hoursPresent order, day before night', () => {
    const rows = buildRegionCompareRows(summary, MCDO_REGIONS)
    expect(rows.map((r) => r.label)).toEqual(['12h Day', '12h Night', '10h Day', '10h Night'])
  })

  it('maps each configured region to its cell (Combined excluded)', () => {
    const rows = buildRegionCompareRows(summary, MCDO_REGIONS)
    expect(rows[1]).toEqual({ label: '12h Night', values: { NCR: 24, 'Region 3': 32 } })
    expect(rows[2]).toEqual({ label: '10h Day', values: { NCR: 18, 'Region 3': 16 } })
  })

  it('returns 0 for a region with no cell at that hours value', () => {
    const rows = buildRegionCompareRows({
      hoursPresent: [12],
      regions: [{ region: 'NCR', cells: [] }],
    }, MCDO_REGIONS)
    expect(rows[0]).toEqual({ label: '12h Day', values: { NCR: 0, 'Region 3': 0 } })
  })

  it('supports a four-region client (PS)', () => {
    const rows = buildRegionCompareRows({
      hoursPresent: [12],
      regions: [{ region: 'Visayas', cells: [{ hours: 12, day: 3, night: 0 }] }],
    }, ['NCR', 'Luzon', 'Visayas', 'Mindanao'])
    expect(rows[0].values).toEqual({ NCR: 0, Luzon: 0, Visayas: 3, Mindanao: 0 })
  })
})
