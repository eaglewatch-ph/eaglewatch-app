import { describe, expect, it } from 'vitest'
import { allNavLinks } from '../admin-nav'
import { anchoredPageByBareHref, isFavouriteActive, pageFor } from '../favourite-match'

const PI = '/dashboard/admin/reports/post-inspections'
const pages = [
  { href: PI }, { href: `${PI}?tab=detachments` }, { href: `${PI}?tab=guide` },
  { href: '/dashboard/admin/human-resources/supervisors?view=allowance' },
  { href: '/dashboard/admin/human-resources/employees' },
]

describe('pageFor', () => {
  it('exact query page wins', () => {
    expect(pageFor(PI, '?tab=guide', pages)?.href).toBe(`${PI}?tab=guide`)
  })
  it('query compared as a param set (order-insensitive), no extras allowed', () => {
    const p = [{ href: '/x?a=1&b=2' }]
    expect(pageFor('/x', '?b=2&a=1', p)?.href).toBe('/x?a=1&b=2')
    expect(pageFor('/x', '?a=1&b=2&c=3', p)).toBeNull()
  })
  it('a plain page stays pinnable whatever filters are in its URL', () => {
    expect(pageFor('/dashboard/admin/human-resources/employees', '?status=on_duty', pages)?.href).toBe('/dashboard/admin/human-resources/employees')
  })
  it('a query page is not offered for its bare path; the bare path resolves to the plain page', () => {
    expect(pageFor(PI, '', pages)?.href).toBe(PI)
    expect(pageFor('/dashboard/admin/human-resources/supervisors', '', pages)).toBeNull()
  })
  it('an href with a #fragment is the page at its path: the URL never carries the fragment', () => {
    const G = '/dashboard/reports/guard/guide'
    const p = [{ href: `${G}#for-supervisors` }, { href: '/x?a=1#frag' }]
    expect(pageFor(G, '', p)?.href).toBe(`${G}#for-supervisors`)
    expect(pageFor('/x', '?a=1', p)?.href).toBe('/x?a=1#frag')
  })
  it('a drill-down under a page is not that page', () => {
    expect(pageFor('/dashboard/admin/human-resources/employees/123', '', pages)).toBeNull()
  })
})

describe('isFavouriteActive', () => {
  it('query favourites light only on their exact tab', () => {
    expect(isFavouriteActive(`${PI}?tab=guide`, PI, '?tab=guide')).toBe(true)
    expect(isFavouriteActive(`${PI}?tab=detachments`, PI, '?tab=guide')).toBe(false)
  })
  it('plain favourites light on the page and its sub-pages', () => {
    expect(isFavouriteActive('/dashboard/admin/human-resources/employees', '/dashboard/admin/human-resources/employees/123', '')).toBe(true)
    expect(isFavouriteActive('/dashboard/admin/human-resources/employees', '/dashboard/admin/human-resources/employees-x', '')).toBe(false)
  })
  it('a query favourite is not lit on the bare path', () => {
    expect(isFavouriteActive(`${PI}?tab=guide`, PI, '')).toBe(false)
  })
  it('a plain favourite stays lit on its page whatever query the URL carries (current behaviour)', () => {
    expect(isFavouriteActive(PI, PI, '?tab=guide')).toBe(true)
  })

  describe("follows the sidebar's own match rules for sidebar pages", () => {
    const DASH = '/dashboard/admin'
    const employees = allNavLinks().find((l) => l.label === 'Employees')!.href
    it('Dashboard (exactMatch) lights only on itself, not on every admin page', () => {
      expect(isFavouriteActive(DASH, DASH, '')).toBe(true)
      expect(isFavouriteActive(DASH, employees, '')).toBe(false)
    })
    it('Dashboard still lights on its drill-downs (matchPrefixes)', () => {
      expect(isFavouriteActive(DASH, '/dashboard/admin/ops/orphan-sa', '')).toBe(true)
    })
    it('Manhour Overview (exactMatch) does not light on a Manhour sub-page', () => {
      const overview = '/dashboard/admin/manhour'
      expect(isFavouriteActive(overview, overview, '')).toBe(true)
      expect(isFavouriteActive(overview, `${overview}/archive`, '')).toBe(false)
    })
    it('a hub-tab favourite lights on its own tab only, not on its siblings or the importer (Companies)', () => {
      const companies = '/dashboard/admin/clients/companies'
      expect(isFavouriteActive(companies, companies, '')).toBe(true)
      expect(isFavouriteActive(companies, `${companies}/logos`, '')).toBe(false)
      expect(isFavouriteActive(companies, `${companies}/groups`, '')).toBe(false)
      expect(isFavouriteActive(companies, `${companies}/import`, '')).toBe(false)
      expect(isFavouriteActive(`${companies}/logos`, `${companies}/logos`, '')).toBe(true)
    })
    it('Discipline Dashboard and Discipline Cases favourites never light together', () => {
      const D = '/dashboard/admin/discipline-cases'
      expect(isFavouriteActive(`${D}/overview`, `${D}/overview`, '')).toBe(true)
      expect(isFavouriteActive(D, `${D}/overview`, '')).toBe(false)
      expect(isFavouriteActive(D, D, '')).toBe(true)
      expect(isFavouriteActive(`${D}/overview`, D, '')).toBe(false)
    })
    it('DMC and DAR favourites never light together; a DMC sheet still lights DMC', () => {
      const M = '/dashboard/admin/manhour'
      expect(isFavouriteActive(`${M}/dmc`, `${M}/dmc`, '')).toBe(true)
      expect(isFavouriteActive(`${M}/dmc`, `${M}/dmc/some-sheet`, '')).toBe(true)
      expect(isFavouriteActive(`${M}/dmc`, `${M}/dar`, '')).toBe(false)
      expect(isFavouriteActive(`${M}/dar`, `${M}/dar`, '')).toBe(true)
      expect(isFavouriteActive(`${M}/dar`, `${M}/dmc`, '')).toBe(false)
    })
    it('Training Curricula does not light on Compliance or the other lenses, and Compliance lights only on itself', () => {
      const T = '/dashboard/admin/training'
      expect(isFavouriteActive(T, T, '')).toBe(true)
      for (const sub of ['compliance', 'dashboard', 'refreshers', 'analytics', 'office-staff']) {
        expect(isFavouriteActive(T, `${T}/${sub}`, '')).toBe(false)
      }
      expect(isFavouriteActive(`${T}/compliance`, `${T}/compliance`, '')).toBe(true)
      expect(isFavouriteActive(`${T}/compliance`, T, '')).toBe(false)
    })
    it('Biometrics Audit lights on its Trends page but not on a sibling Manhour Checks tab', () => {
      const M = '/dashboard/admin/manhour'
      expect(isFavouriteActive(`${M}/biometrics`, `${M}/crosscheck-trends`, '')).toBe(true)
      expect(isFavouriteActive(`${M}/biometrics`, `${M}/manpower-deviation`, '')).toBe(false)
    })
    it('Employees (no exactMatch) still lights on a record page', () => {
      expect(isFavouriteActive(employees, `${employees}/123`, '')).toBe(true)
    })
    it('Supervisors Portal and its Guide favourites never light together; the portal still lights on its sub-pages', () => {
      const P = '/dashboard/supervisors-portal'
      expect(isFavouriteActive(`${P}/guide`, `${P}/guide`, '')).toBe(true)
      expect(isFavouriteActive(P, `${P}/guide`, '')).toBe(false)
      expect(isFavouriteActive(P, P, '')).toBe(true)
      expect(isFavouriteActive(`${P}/guide`, P, '')).toBe(false)
      expect(isFavouriteActive(P, `${P}/roster`, '')).toBe(true)
      expect(isFavouriteActive(`${P}/guide`, `${P}/roster`, '')).toBe(false)
    })
    it('an href that is not a sidebar page keeps the plain prefix rule', () => {
      expect(isFavouriteActive('/not/a/nav/page', '/not/a/nav/page/child', '')).toBe(true)
    })
  })
})

describe('nested favourites yield (#1802)', () => {
  const GM = '/dashboard/admin/deployment/guard-movement'
  const OUT = `${GM}/tracker`
  const IDOF = '/dashboard/admin/clients/idof'
  const IDOF_CHILDREN = ['augmentation', 'post-proposals', 'waiting-on-accounting', 'shift-changes'].map((s) => `${IDOF}/${s}`)

  it('Guard Movement does not light on Out Guards; Out Guards does', () => {
    expect(isFavouriteActive(GM, OUT, '')).toBe(false)
    expect(isFavouriteActive(OUT, OUT, '')).toBe(true)
  })
  it('Guard Movement still lights on its own page and on a non-yielding sub-page', () => {
    expect(isFavouriteActive(GM, GM, '')).toBe(true)
    expect(isFavouriteActive(GM, `${GM}/abc/print`, '')).toBe(true)
  })
  it('IDOF Command Center does not light on its four child pages (or a sub-path); each child does', () => {
    for (const child of IDOF_CHILDREN) {
      expect(isFavouriteActive(IDOF, child, '')).toBe(false)
      expect(isFavouriteActive(child, child, '')).toBe(true)
    }
    expect(isFavouriteActive(IDOF, `${IDOF}/augmentation/123`, '')).toBe(false)
  })
  it('IDOF Command Center still lights on itself and its other sub-pages', () => {
    expect(isFavouriteActive(IDOF, IDOF, '')).toBe(true)
    expect(isFavouriteActive(IDOF, `${IDOF}/posts-vs-idof`, '')).toBe(true)
  })
})

describe('anchoredPageByBareHref', () => {
  const G = '/dashboard/reports/guard/guide'
  it('maps the bare path to the anchored page only when the viewer lacks the bare page', () => {
    expect(anchoredPageByBareHref([{ href: `${G}#for-supervisors` }, { href: '/a' }]).get(G)).toBe(`${G}#for-supervisors`)
    expect(anchoredPageByBareHref([{ href: G }, { href: `${G}#for-supervisors` }]).size).toBe(0)
  })
})
