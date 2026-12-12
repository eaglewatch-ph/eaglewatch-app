import { describe, it, expect } from 'vitest'
import { SECTION_IDS, defaultOpenSections, readOpenSections, writeOpenSections } from './sections'

describe('ci sections', () => {
  it('twelve sections; client sections open for everyone; internal only for admins; Right now always open first visit', () => {
    expect(SECTION_IDS).toHaveLength(12)
    expect(defaultOpenSections(true)).toEqual(new Set(SECTION_IDS))
    const sa = defaultOpenSections(false)
    expect(sa.has('now')).toBe(true)
    expect(sa.has('volume')).toBe(true)
    expect(sa.has('people')).toBe(false)
    expect(sa.has('dq')).toBe(false)
  })
  it('remembers under ci-stats.sections and survives a throwing storage', () => {
    const store: Record<string, string> = { 'ci-stats.sections': JSON.stringify(['volume', 'bogus']) }
    const ls = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v } }
    expect(readOpenSections(true, ls)).toEqual(new Set(['volume']))
    const broken = { getItem: () => { throw new Error('x') }, setItem: () => { throw new Error('x') } }
    expect(readOpenSections(false, broken)).toEqual(defaultOpenSections(false))
    expect(() => writeOpenSections(new Set(['now']), broken)).not.toThrow()
  })
})
