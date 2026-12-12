import { describe, it, expect } from 'vitest'
import { queryTokens, guardHaystack, matchesTokens } from './portal-filter'
import type { Doc201Guard } from './portal-rows'

const guard: Doc201Guard = {
  id: 'g1',
  fullName: 'Vomiti, Yacegu L.',
  guardCode: '16156',
  position: 'Guard',
  employeeType: 'guard',
  detachmentId: 'd1',
  detachmentName: 'Store 126',
}

describe('queryTokens', () => {
  it('lowercases and splits on whitespace, dropping empties', () => {
    expect(queryTokens('  Vom   YAC ')).toEqual(['vom', 'yac'])
  })

  it('returns [] for an empty / whitespace-only query', () => {
    expect(queryTokens('')).toEqual([])
    expect(queryTokens('   ')).toEqual([])
  })
})

describe('guardHaystack', () => {
  it('includes name, code, detachment and position, lowercased', () => {
    expect(guardHaystack(guard)).toBe('vomiti, yacegu l. 16156 store 126 guard')
  })

  it('appends extras and skips null/undefined ones', () => {
    expect(guardHaystack(guard, ['NBI', null, undefined])).toContain('nbi')
  })

  it('tolerates a guard with no code or detachment', () => {
    const bare: Doc201Guard = { ...guard, guardCode: null, detachmentName: null, position: null }
    expect(guardHaystack(bare)).toBe('vomiti, yacegu l.')
  })
})

describe('matchesTokens', () => {
  const hay = guardHaystack(guard)

  it('matches when every token appears (AND semantics)', () => {
    // The point of AND-over-tokens: surname-first storage means "vom yac"
    // has no single contiguous substring to match.
    expect(matchesTokens(hay, queryTokens('vom yac'))).toBe(true)
  })

  it('rejects when any token is missing', () => {
    expect(matchesTokens(hay, queryTokens('vom zzz'))).toBe(false)
  })

  it('matches on guard code and detachment', () => {
    expect(matchesTokens(hay, queryTokens('16156'))).toBe(true)
    expect(matchesTokens(hay, queryTokens('126'))).toBe(true)
  })

  it('matches everything on an empty query', () => {
    expect(matchesTokens(hay, [])).toBe(true)
  })
})
