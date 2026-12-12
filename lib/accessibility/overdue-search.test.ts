import { describe, expect, it } from 'vitest'
import { filterOverdueRowsByQuery } from './overdue-search'

const rows = [
  { guardName: 'Juan Dela Cruz', guardCode: 'EG-1234' },
  { guardName: 'Maria Santos', guardCode: null },
  { guardName: null, guardCode: 'EG-9999' },
]

describe('filterOverdueRowsByQuery', () => {
  it('ignores case and surrounding spaces in a name search', () => {
    expect(filterOverdueRowsByQuery(rows, '  JUAN ')).toEqual([rows[0]])
  })
  it('finds a guard by code, whatever the case, including rows with no name', () => {
    expect(filterOverdueRowsByQuery(rows, 'eg-1234')).toEqual([rows[0]])
    expect(filterOverdueRowsByQuery(rows, 'EG-9999')).toEqual([rows[2]])
  })
  it('an empty or missing query keeps every row; no match is an empty list', () => {
    expect(filterOverdueRowsByQuery(rows, '')).toEqual(rows)
    expect(filterOverdueRowsByQuery(rows, '   ')).toEqual(rows)
    expect(filterOverdueRowsByQuery(rows, null)).toEqual(rows)
    expect(filterOverdueRowsByQuery(rows, 'zzz')).toEqual([])
  })
})
