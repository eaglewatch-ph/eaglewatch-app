import { describe, expect, it } from 'vitest'
import { activeTabHref } from '../active-tab'

const HREFS = ['/a/inspection', '/a/inspection/det', '/a/uir', '/a/stores']

describe('activeTabHref', () => {
  it('returns the single tab whose href prefixes the path', () => {
    expect(activeTabHref('/a/uir/123', HREFS)).toBe('/a/uir')
    expect(activeTabHref('/a/stores', HREFS)).toBe('/a/stores')
  })

  it('picks the longest href when two prefix the path (never two tabs)', () => {
    expect(activeTabHref('/a/inspection/det/9', HREFS)).toBe('/a/inspection/det')
    expect(activeTabHref('/a/inspection/9', HREFS)).toBe('/a/inspection')
  })

  it('stops at a path boundary: a sibling that merely shares a prefix never matches', () => {
    expect(activeTabHref('/a/storesX', HREFS)).toBeUndefined()
    expect(activeTabHref('/a/uir-archive/1', HREFS)).toBeUndefined()
    expect(activeTabHref('/a/inspectionx', HREFS)).toBeUndefined()
    // the boundary-safe longest match still wins over a shorter one
    expect(activeTabHref('/a/inspection/detx', HREFS)).toBe('/a/inspection')
    expect(activeTabHref('/a/inspection/det', HREFS)).toBe('/a/inspection/det')
  })

  it('is independent of the order the hrefs are listed in', () => {
    expect(activeTabHref('/a/inspection/det', [...HREFS].reverse())).toBe('/a/inspection/det')
  })

  it('returns undefined when no tab matches', () => {
    expect(activeTabHref('/elsewhere', HREFS)).toBeUndefined()
    expect(activeTabHref('/a', HREFS)).toBeUndefined()
  })
})
