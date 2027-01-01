import { describe, it, expect } from 'vitest'
import { searchParamsToQuery } from '../list-url-state'

describe('searchParamsToQuery (old-route redirect)', () => {
  it('keeps every key incl. repeated ones, drops undefined', () => {
    expect(searchParamsToQuery({ sa: 'Cruz, Ana', hrs: '10', page: '2', x: undefined, tag: ['a', 'b'] }))
      .toBe('sa=Cruz%2C+Ana&hrs=10&page=2&tag=a&tag=b')
  })
  it('the old /store-shifts → /dashboard redirect carries ?asof (and from/to) through untouched', () => {
    expect(searchParamsToQuery({ from: '2026-09-01', to: '2026-09-30', asof: '2026-09-15', as: 'emp-1' }))
      .toBe('from=2026-09-01&to=2026-09-30&asof=2026-09-15&as=emp-1')
  })
})
