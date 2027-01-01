import { describe, expect, it } from 'vitest'
import { MCDO_STORE_CSV_COLUMNS, psStoreCsvColumns } from '../stores-csv'

// Both Dashboards and Territories download these. A renamed, dropped or reordered column breaks the sheets built on them.
describe('store list CSV columns', () => {
  it("keeps McDonald's 14 headers", () => {
    expect(MCDO_STORE_CSV_COLUMNS.map((c) => c.header)).toEqual([
      'Store', 'City', 'Region', 'SA', 'Franchise', 'Day hrs', 'Day window', 'Night hrs', 'Night window', 'Authorized today',
      'Reliever ratio', 'Net relievers', 'Guards filled', 'Guards required',
    ])
  })

  it("keeps Planet Sports' 13 headers", () => {
    expect(psStoreCsvColumns(false).map((c) => c.header)).toEqual([
      'Store', 'Brand', 'Area', 'SA', 'City', 'Guard', 'Guard phone', 'Authorized today', 'Basis', 'Reliever ratio',
      'Net relievers', 'Guards filled', 'Guards required',
    ])
  })
})
