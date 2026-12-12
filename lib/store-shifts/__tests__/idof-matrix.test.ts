import { describe, it, expect } from 'vitest'
import { buildIdofMatrixRows } from '../idof-matrix'

describe('buildIdofMatrixRows', () => {
  it('orders rows by the config region order and computes totals', () => {
    const idofPosts = [
      { region: 'Region 3', day: 5, night: 1 },
      { region: 'NCR', day: 10, night: 0 },
      { region: 'Combined', day: 15, night: 1 },
    ]
    const rows = buildIdofMatrixRows(idofPosts, ['NCR', 'Region 3'])
    expect(rows.map((r) => r.region)).toEqual(['NCR', 'Region 3', 'Combined'])
    expect(rows[0]).toMatchObject({ region: 'NCR', day: 10, night: 0, total: 10 })
    expect(rows[1]).toMatchObject({ region: 'Region 3', day: 5, night: 1, total: 6 })
    expect(rows[2]).toMatchObject({ region: 'Combined', day: 15, night: 1, total: 16 })
  })

  it('emits a zero row for a config region absent from the data', () => {
    const rows = buildIdofMatrixRows([{ region: 'NCR', day: 3, night: 0 }], ['NCR', 'Region 3'])
    expect(rows.find((r) => r.region === 'Region 3')).toMatchObject({ day: 0, night: 0, total: 0 })
  })
})
