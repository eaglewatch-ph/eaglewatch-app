// lib/experience/import-csv.test.ts
import { describe, it, expect } from 'vitest'
import { parsePriorEmploymentCsv } from './import-csv'

describe('parsePriorEmploymentCsv', () => {
  it('parses rows, skips a header line, trims cells', () => {
    const out = parsePriorEmploymentCsv(
      'prior_code,start_date,end_date,exit_reason,note\n10304, 2018-06-27 ,2023-12-28,dismissed,\n11111,2019-01-01,2019-06-01,,left early',
    )
    expect(out.errors).toEqual([])
    expect(out.rows).toEqual([
      { line: 2, code: '10304', start: '2018-06-27', end: '2023-12-28', exitReason: 'dismissed', note: null },
      { line: 3, code: '11111', start: '2019-01-01', end: '2019-06-01', exitReason: null, note: 'left early' },
    ])
  })

  it('rejects malformed dates, bad reasons, and backout', () => {
    const out = parsePriorEmploymentCsv(
      '10304,27/06/2018,2023-12-28,,\n11111,2019-01-01,2019-06-01,retrenched,\n12222,2019-01-01,2019-06-01,backout,',
    )
    expect(out.rows).toEqual([])
    expect(out.errors.map(e => e.line)).toEqual([1, 2, 3])
    expect(out.errors[2].message).toMatch(/back-out/i)
  })

  it('flags duplicate codes within the file', () => {
    const out = parsePriorEmploymentCsv('10304,2018-06-27,2023-12-28,,\n10304,2018-01-01,2018-02-01,,')
    expect(out.rows).toHaveLength(1)
    expect(out.errors[0]).toMatchObject({ line: 2 })
  })

  it('reason unknown_legacy is accepted as "leave unchanged"', () => {
    const out = parsePriorEmploymentCsv('10304,2018-06-27,2023-12-28,unknown_legacy,')
    expect(out.rows[0].exitReason).toBeNull()
  })

  it('ignores blank lines', () => {
    const out = parsePriorEmploymentCsv('\n10304,2018-06-27,2023-12-28,,\n\n')
    expect(out.rows).toHaveLength(1)
    expect(out.errors).toEqual([])
  })
})
