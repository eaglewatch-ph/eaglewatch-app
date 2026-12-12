import { describe, it, expect } from 'vitest'
import { parseScopedQuery, scopesForPages, PALETTE_SCOPES } from '../scoped-query'

const DET = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b'
const scopeOf = (q: string) => parseScopedQuery(q).scope?.scope ?? null

describe('parseScopedQuery', () => {
  it('recognises every keyword, case-insensitively, and strips it from the term', () => {
    for (const q of ['bio inoza', 'Bio inoza', 'biometric inoza', 'BIOMETRICS inoza', '  bio   inoza ']) {
      expect(scopeOf(q)).toBe('biometrics')
      expect(parseScopedQuery(q).term).toBe('inoza')
    }
    expect(scopeOf('dar inoza')).toBe('dar')
    expect(scopeOf('DMC inoza')).toBe('dmc')
  })

  it('keeps multi-word site names intact', () => {
    expect(parseScopedQuery('dar inoza tower').term).toBe('inoza tower')
  })

  it('leaves ordinary queries alone — a bare keyword or a word that merely starts with one', () => {
    for (const q of ['bio', 'bio ', 'dar', 'dmc ', 'biotech plaza', 'darwin st', ' inoza ']) {
      expect(scopeOf(q)).toBeNull()
    }
    expect(parseScopedQuery(' inoza ').term).toBe('inoza')
  })

  it('only matches scopes it is given', () => {
    const onlyDar = PALETTE_SCOPES.filter((s) => s.scope === 'dar')
    expect(parseScopedQuery('bio inoza', onlyDar).scope).toBeNull()
    expect(parseScopedQuery('dar inoza', onlyDar).scope?.scope).toBe('dar')
  })
})

describe('scopesForPages', () => {
  it('offers a scope only when the viewer can see its page', () => {
    expect(scopesForPages([]).map((s) => s.scope)).toEqual([])
    expect(scopesForPages(['/dashboard/admin/manhour/dmc']).map((s) => s.scope)).toEqual(['dmc'])
    expect(scopesForPages(PALETTE_SCOPES.map((s) => s.gateHref)).map((s) => s.scope)).toEqual(['biometrics', 'dar', 'dmc'])
  })
})

describe('scope destinations', () => {
  const href = (scope: string, id: string) => PALETTE_SCOPES.find((s) => s.scope === scope)!.hrefFor(id)
  it('builds each per-site link and refuses non-ids', () => {
    expect(href('biometrics', DET)).toBe(`/dashboard/admin/manhour/biometrics?det=${DET}`)
    expect(href('dar', DET)).toBe(`/dashboard/admin/manhour/dar/${DET}`)
    expect(href('dmc', DET)).toBe(`/dashboard/admin/manhour/dmc?det=${DET}`)
    for (const s of ['biometrics', 'dar', 'dmc']) expect(href(s, 'not-an-id')).toBeNull()
  })

  it('gates on hrefs that exist as palette pages', async () => {
    const { ADMIN_PAGES } = await import('../pages')
    const pages = new Set(ADMIN_PAGES.map((p) => p.href))
    for (const s of PALETTE_SCOPES) expect(pages.has(s.gateHref)).toBe(true)
  })
})
