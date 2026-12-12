// lib/nav/__tests__/soundoff-inspection-highlight.test.ts
import { describe, it, expect } from 'vitest'
import { allNavLinks } from '@/lib/nav/admin-nav'
import { isNavLinkActive } from '../active'
import { INSPECTION_DETAIL_BASE, INSPECTION_LIST_PATH, SOUNDOFF_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

const SA = '/dashboard/reports/securityassistant'
// Sidebar rows only (palette-only links never render as a NavItem).
const lit = (p: string) =>
  allNavLinks().filter((l) => !l.paletteOnly && isNavLinkActive(p, l)).map((l) => l.label)

describe('Sound-off & Inspection sidebar highlight', () => {
  it.each([
    SOUNDOFF_PATH,
    INSPECTION_LIST_PATH.mcdo,
    INSPECTION_LIST_PATH.planet_sports,
    INSPECTION_LIST_PATH.planet_sports_det,
    `${INSPECTION_DETAIL_BASE.mcdo}/abc`,
    `${INSPECTION_DETAIL_BASE.mcdo}/new`,
    `${INSPECTION_DETAIL_BASE.planet_sports}/abc`,
    `${INSPECTION_DETAIL_BASE.planet_sports_det}/abc`,
    `${INSPECTION_DETAIL_BASE.planet_sports_det}/new`,
  ])('%s lights Sound-off & Inspection, not McDonald\'s / Planet Sports', (p) => {
    const labels = lit(p)
    expect(labels).toContain('Sound-off & Inspection')
    expect(labels).not.toContain("McDonald's")
    expect(labels).not.toContain('Planet Sports')
  })

  it.each([
    [`${SA}/mcdonalds/dashboard`, "McDonald's"],
    [`${SA}/mcdonalds/soundoff`, "McDonald's"],
    [`${SA}/planet-sports/dashboard`, 'Planet Sports'],
  ])('%s still lights %s', (p, label) => {
    expect(lit(p)).toContain(label)
    expect(lit(p)).not.toContain('Sound-off & Inspection')
  })
})

describe('isNavLinkActive excludePrefixes', () => {
  const link = { href: '/a', matchPrefixes: ['/a'], excludePrefixes: ['/a/x'] }
  it('excludes the prefix and everything under it', () => {
    expect(isNavLinkActive('/a/x', link)).toBe(false)
    expect(isNavLinkActive('/a/x/1', link)).toBe(false)
  })
  it('does not exclude a sibling that merely shares the text', () => {
    expect(isNavLinkActive('/a/xy', link)).toBe(true)
    expect(isNavLinkActive('/a', link)).toBe(true)
  })
})
