import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RANKED_PER_PAGE, RANKED_ALL_PER_PAGE, formatRankedPerPage, parseRankedPage, parseRankedPerPage, rankedPerPageLabel,
} from './ranked-paging'

describe('ranked paging helpers', () => {
  it('per page: 10 / 15 / 25 / 50 / 100 / all parse; anything else is the default of 15', () => {
    expect(parseRankedPerPage('15')).toBe(15)
    expect(parseRankedPerPage('25')).toBe(25)
    expect(parseRankedPerPage('50')).toBe(50)
    expect(parseRankedPerPage('100')).toBe(100)
    expect(parseRankedPerPage('all')).toBe(RANKED_ALL_PER_PAGE)
    expect(parseRankedPerPage(null)).toBe(15)
    for (const bad of [null, undefined, '', '7', '100000', '-1', 'x', '10.5']) expect(parseRankedPerPage(bad)).toBe(DEFAULT_RANKED_PER_PAGE)
  })
  it('per page round-trips through the URL form, the default being omitted', () => {
    expect(formatRankedPerPage(15)).toBe('')
    expect(formatRankedPerPage(10)).toBe('10')
    expect(formatRankedPerPage(25)).toBe('25')
    expect(formatRankedPerPage(RANKED_ALL_PER_PAGE)).toBe('all')
    for (const n of [10, 15, 25, 50, 100, RANKED_ALL_PER_PAGE]) expect(parseRankedPerPage(formatRankedPerPage(n))).toBe(n)
    expect(rankedPerPageLabel(RANKED_ALL_PER_PAGE)).toBe('All')
    expect(rankedPerPageLabel(25)).toBe('25')
  })
  it('page: positive whole numbers only, else null', () => {
    expect(parseRankedPage('3')).toBe(3)
    for (const bad of [null, undefined, '', '0', '-2', '1.5', 'abc']) expect(parseRankedPage(bad)).toBeNull()
  })
})
