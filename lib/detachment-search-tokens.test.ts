// lib/detachment-search-tokens.test.ts
import { describe, it, expect } from 'vitest'
import { tokenizeDetachmentSearch } from './detachment-search-tokens'

describe('tokenizeDetachmentSearch', () => {
  it('returns empty array for empty input', () => {
    expect(tokenizeDetachmentSearch('')).toEqual([])
    expect(tokenizeDetachmentSearch('   ')).toEqual([])
  })

  it('returns single lowercased token for one word', () => {
    expect(tokenizeDetachmentSearch('Ayala')).toEqual(['ayala'])
  })

  it('splits on whitespace and lowercases each token', () => {
    expect(tokenizeDetachmentSearch('Ayala  Makati')).toEqual(['ayala', 'makati'])
  })

  it('escapes ILIKE wildcards % and _ inside tokens', () => {
    expect(tokenizeDetachmentSearch('100%_off')).toEqual(['100\\%\\_off'])
  })

  it('strips comma + parens (PostgREST .or() metachars)', () => {
    expect(tokenizeDetachmentSearch('Ayala, (B)')).toEqual(['ayala', 'b'])
  })
})
