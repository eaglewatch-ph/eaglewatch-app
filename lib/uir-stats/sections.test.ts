import { describe, it, expect } from 'vitest'
import { SECTION_IDS, defaultOpenSections, readOpenSections, writeOpenSections } from './sections'

describe('sections', () => {
  it('defaults: client sections open for everyone; internal ones only for admins', () => {
    expect(defaultOpenSections(true)).toEqual(new Set(SECTION_IDS))
    const sa = defaultOpenSections(false)
    expect(sa.has('volume')).toBe(true)
    expect(sa.has('types')).toBe(true)
    expect(sa.has('pipeline')).toBe(false)
    expect(sa.has('people')).toBe(false)
    expect(sa.has('dq')).toBe(false)
  })
  it('reads a stored set, ignoring unknown ids, and falls back when storage throws', () => {
    const store: Record<string, string> = { 'uir-stats.sections': JSON.stringify(['volume', 'bogus']) }
    const ls = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v } }
    expect(readOpenSections(true, ls)).toEqual(new Set(['volume']))
    const broken = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') } }
    expect(readOpenSections(false, broken)).toEqual(defaultOpenSections(false))
    expect(() => writeOpenSections(new Set(['where']), broken)).not.toThrow()
    writeOpenSections(new Set(['where']), ls)
    expect(store['uir-stats.sections']).toBe('["where"]')
  })
})
