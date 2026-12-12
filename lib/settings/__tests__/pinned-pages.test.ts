import { describe, expect, it } from 'vitest'
import { ADMIN_PAGES, pagesForNav } from '@/lib/cmdk/pages'
import { MAX_PINNED_PAGES, PINNABLE_HREFS, sanitizePinnedPages } from '../pinned-pages'

const a = ADMIN_PAGES[0].href, b = ADMIN_PAGES[1].href, c = ADMIN_PAGES[2].href

describe('sanitizePinnedPages', () => {
  it('keeps known hrefs in the person’s order, dropping unknown and duplicate ones', () => {
    expect(sanitizePinnedPages([c, '/nope', a, c, 42, b])).toEqual([c, a, b])
  })
  it('caps at 12', () => {
    const many = ADMIN_PAGES.slice(0, 20).map((p) => p.href)
    expect(sanitizePinnedPages(many)).toEqual(many.slice(0, MAX_PINNED_PAGES))
    expect(MAX_PINNED_PAGES).toBe(12)
  })
  it('null / non-array → []', () => {
    expect(sanitizePinnedPages(null)).toEqual([])
    expect(sanitizePinnedPages('x')).toEqual([])
  })
})

describe('PINNABLE_HREFS', () => {
  it('covers every page any role\'s palette can list', () => {
    for (const roles of [['guard'], ['sa'], ['supervisor']]) {
      const pages = pagesForNav({ roles: roles as never, isAdmin: false, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true, canView: () => false })
      for (const p of pages) expect(PINNABLE_HREFS.has(p.href), p.href).toBe(true)
    }
    const adminPages = pagesForNav({ roles: ['admin'] as never, isAdmin: true, isSuperAdmin: true, arrivalEnabled: true, guideVisible: true, canView: () => true })
    for (const p of adminPages) expect(PINNABLE_HREFS.has(p.href), p.href).toBe(true)
  })
})
