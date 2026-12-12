import { describe, it, expect } from 'vitest'
import { resolvePrevCodeEndDates } from './prev-codes'

const history = [
  { guard_code: 'EW-1042', start_date: '2021-03-01', end_date: null },        // current
  { guard_code: 'EW-0911', start_date: '2018-01-01', end_date: '2020-05-12' }, // prior stint
  { guard_code: 'EW-0455', start_date: '2015-06-01', end_date: '2017-09-30' },
]

describe('resolvePrevCodeEndDates', () => {
  it('matches each prev code to its employment end date', () => {
    expect(resolvePrevCodeEndDates(['EW-0911'], history)).toEqual([
      { code: 'EW-0911', endDate: '2020-05-12' },
    ])
  })

  it('returns null endDate when no history row matches', () => {
    expect(resolvePrevCodeEndDates(['EW-9999'], history)).toEqual([
      { code: 'EW-9999', endDate: null },
    ])
  })

  it('handles multiple codes, preserving input order', () => {
    expect(resolvePrevCodeEndDates(['EW-0911', 'EW-0455'], history)).toEqual([
      { code: 'EW-0911', endDate: '2020-05-12' },
      { code: 'EW-0455', endDate: '2017-09-30' },
    ])
  })

  it('dedupes repeated codes and ignores empty/nullish entries', () => {
    expect(resolvePrevCodeEndDates(['EW-0911', 'EW-0911', '', null as unknown as string], history))
      .toEqual([{ code: 'EW-0911', endDate: '2020-05-12' }])
  })

  it('returns [] for empty / nullish input', () => {
    expect(resolvePrevCodeEndDates([], history)).toEqual([])
    expect(resolvePrevCodeEndDates(null as unknown as string[], history)).toEqual([])
  })
})
