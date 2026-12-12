import { describe, it, expect } from 'vitest'
import {
  PAGE_SIZE, sanitizeSearch, clampPage, pageOffset, totalPages, buildOrParts,
} from './search'

describe('sanitizeSearch', () => {
  it('returns empty string for nullish / blank input', () => {
    expect(sanitizeSearch(undefined)).toBe('')
    expect(sanitizeSearch(null)).toBe('')
    expect(sanitizeSearch('   ')).toBe('')
  })
  it('strips PostgREST-reserved / wildcard chars that would break .or() grammar', () => {
    // commas, parens, %, _, *, backslash → space
    expect(sanitizeSearch('a,b(c)%_*\\d')).toBe('a b c d')
  })
  it('collapses whitespace and trims', () => {
    expect(sanitizeSearch('  foo   bar ')).toBe('foo bar')
  })
  it('caps length at 100 chars', () => {
    expect(sanitizeSearch('x'.repeat(200))).toHaveLength(100)
  })
})

describe('clampPage', () => {
  it('defaults to 1 for junk / missing / non-positive', () => {
    expect(clampPage(undefined)).toBe(1)
    expect(clampPage('0')).toBe(1)
    expect(clampPage('-3')).toBe(1)
    expect(clampPage('abc')).toBe(1)
  })
  it('parses a valid positive page', () => {
    expect(clampPage('4')).toBe(4)
  })
})

describe('pageOffset', () => {
  it('is zero-based on PAGE_SIZE', () => {
    expect(pageOffset(1)).toBe(0)
    expect(pageOffset(2)).toBe(PAGE_SIZE)
    expect(pageOffset(3)).toBe(PAGE_SIZE * 2)
  })
  it('clamps page < 1 to page 1 offset', () => {
    expect(pageOffset(0)).toBe(0)
  })
})

describe('totalPages', () => {
  it('is at least 1 even for 0 rows', () => {
    expect(totalPages(0)).toBe(1)
  })
  it('ceils on PAGE_SIZE', () => {
    expect(totalPages(PAGE_SIZE)).toBe(1)
    expect(totalPages(PAGE_SIZE + 1)).toBe(2)
  })
})

describe('buildOrParts', () => {
  it('builds ilike parts for each text column', () => {
    expect(buildOrParts(['uir_ref'], 'abc', [])).toEqual(['uir_ref.ilike.%abc%'])
    expect(buildOrParts(['inspection_ref', 'guard_name'], 'abc', [])).toEqual([
      'inspection_ref.ilike.%abc%',
      'guard_name.ilike.%abc%',
    ])
  })
  it('adds an in.() part for each resolved fk with ids', () => {
    expect(buildOrParts([], 'x', [{ fkCol: 'sa_id', ids: ['a', 'b'] }])).toEqual([
      'sa_id.in.(a,b)',
    ])
  })
  it('skips resolved fks with no ids', () => {
    expect(buildOrParts(['uir_ref'], 'x', [{ fkCol: 'sa_id', ids: [] }])).toEqual([
      'uir_ref.ilike.%x%',
    ])
  })
  it('combines text and fk parts', () => {
    expect(buildOrParts(['guard_name'], 'x', [{ fkCol: 'detachment_id', ids: ['d1'] }])).toEqual([
      'guard_name.ilike.%x%',
      'detachment_id.in.(d1)',
    ])
  })
})
