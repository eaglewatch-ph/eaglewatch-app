import { describe, expect, it } from 'vitest'
import { pageSlice, parseMsParams } from '../page-params'

const none = { pair: 0, auto: 0, differences: 0, paired: 0 }

// Failure caught: a bookmarked or hand-edited URL (unknown tab, per_page=7, page=abc) opening a blank page or an invalid page size.
describe('parseMsParams', () => {
  it('no tab opens the first list that has rows, else Paired & skipped; an unknown tab does the same', () => {
    expect(parseMsParams({}, { ...none, auto: 3, differences: 1 }).tab).toBe('auto')
    expect(parseMsParams({}, { ...none, differences: 1 }).tab).toBe('differences')
    expect(parseMsParams({}, none).tab).toBe('paired')
    expect(parseMsParams({ tab: 'bogus' }, { ...none, pair: 2 }).tab).toBe('pair')
    expect(parseMsParams({ tab: 'import' }, { ...none, pair: 2 }).tab).toBe('import')
  })
  it('a bad page size or page number falls back to 25 / page 1', () => {
    expect(parseMsParams({ per_page: '7' }, none).perPage).toBe(25)
    expect(parseMsParams({ per_page: '50' }, none).perPage).toBe(50)
    expect(parseMsParams({ page: 'abc' }, none).page).toBe(1)
    expect(parseMsParams({ page: '0' }, none).page).toBe(1)
    expect(parseMsParams({ page: '3', per_page: ['10', '50'] }, none)).toMatchObject({ page: 3, perPage: 10 })
  })
})

// Failure caught: a search with pattern characters or Tagalog letters throwing (a regex built from the text) or silently matching nothing; a page past the end
// (a row was just paired from the last page) showing an empty page while rows exist.
describe('pageSlice', () => {
  const rows = Array.from({ length: 60 }, (_, i) => `Row ${i + 1}`)
  const id = (s: string) => s
  it('cuts one page and reports the last page', () => {
    const r = pageSlice(rows, { q: '', page: 3, perPage: 25 }, id)
    expect(r).toMatchObject({ total: 60, page: 3, lastPage: 3 })
    expect(r.items).toHaveLength(10)
    expect(r.items[0]).toBe('Row 51')
  })
  it('a page past the end clamps to the last page', () => {
    expect(pageSlice(rows, { q: '', page: 99, perPage: 25 }, id)).toMatchObject({ page: 3, total: 60 })
  })
  it('folds case and diacritics, so "parañaque" finds PARANAQUE and Parañaque', () => {
    const r = pageSlice(['PARANAQUE / Site', 'Parañaque', 'Makati'], { q: 'parañaque', page: 1, perPage: 25 }, id)
    expect(r.items).toEqual(['PARANAQUE / Site', 'Parañaque'])
    expect(pageSlice(['Parañaque'], { q: 'PARANAQUE', page: 1, perPage: 25 }, id).total).toBe(1)
  })
  it('pattern characters are plain text', () => {
    expect(() => pageSlice(rows, { q: 'a+(b', page: 1, perPage: 25 }, id)).not.toThrow()
    expect(pageSlice(['a+(b site', 'ab'], { q: 'a+(b', page: 1, perPage: 25 }, id).items).toEqual(['a+(b site'])
  })
  it('an empty list is one empty page', () => {
    expect(pageSlice([], { q: '', page: 5, perPage: 25 }, id)).toEqual({ items: [], total: 0, page: 1, lastPage: 1 })
  })
})
