// The portal scope lives in the URL, so any nav that drops a scope key wipes
// the header's filters — and, for the tab bars, leaves EVERY other tab's href
// unscoped for the rest of the session. These tests pin the two properties
// that regression depended on: no tab opts out, and no scope key is forgotten.
import { describe, it, expect } from 'vitest'
import {
  PORTAL_TABS, TOP_STRIP_TABS, GUIDE_TAB, BOTTOM_PRIMARY_TABS, MORE_TABS,
  MORE_SECTIONS, portalPickPath, isTabActive, PORTAL_SCOPE_KEYS, portalScopeQuery, portalScopeHref, portalTabHref, PORTAL_BASE, guideHiddenPaths, SUPERVISOR_GUIDE_HREF,
} from '../portal-nav-config'

const FULL = {
  det: 'd1', dets: 'd1,d2', sup: 's1', client: 'c1', view: 'v1',
}

describe('portalScopeQuery', () => {
  it('carries every scope key', () => {
    const qs = portalScopeQuery(new URLSearchParams(FULL))
    for (const k of PORTAL_SCOPE_KEYS) expect(qs).toContain(`${k}=`)
  })

  it('carries dets — the multi-detachment selection the bubble picker writes', () => {
    expect(portalScopeQuery(new URLSearchParams({ dets: 'a,b' }))).toBe('?dets=a%2Cb')
  })

  it('ignores non-scope params (page-local filters stay page-local)', () => {
    const qs = portalScopeQuery(new URLSearchParams({ det: 'd1', tab: 'expired', rq_page: '3' }))
    expect(qs).toBe('?det=d1')
  })

  it('returns an empty string, not a bare "?", when nothing is scoped', () => {
    expect(portalScopeQuery(new URLSearchParams())).toBe('')
  })
})

describe('every portal tab carries the scope', () => {
  // Notifications and Guide used to render a bare basePath. Landing on either
  // blanked the header and unscoped the other 11 tabs — and Notifications is a
  // primary slot on both bars, so it was one tap away at all times.
  // Exercises portalTabHref — the single href builder BOTH bars call — so a
  // future per-tab opt-out has to break this test to ship.
  const params = new URLSearchParams(FULL)
  const bars: Array<[string, typeof PORTAL_TABS]> = [
    ['top strip', TOP_STRIP_TABS],
    ['bottom primary', BOTTOM_PRIMARY_TABS],
    ['more sheet', MORE_TABS],
  ]
  for (const [name, tabs] of bars) {
    it(`${name}: every tab href carries every scope key`, () => {
      expect(tabs.length).toBeGreaterThan(0)
      for (const tab of tabs) {
        const href = portalTabHref(tab, params)
        for (const k of PORTAL_SCOPE_KEYS) {
          expect(href, `${tab.basePath} dropped ${k}`).toContain(`${k}=`)
        }
      }
    })
  }

  it('an unscoped session still gets clean hrefs', () => {
    for (const tab of PORTAL_TABS) {
      expect(portalTabHref(tab, new URLSearchParams())).toBe(tab.href ?? tab.basePath)
    }
  })

  it('the two global surfaces are still present (they are scoped, not removed)', () => {
    const paths = PORTAL_TABS.map((t) => t.basePath)
    expect(paths).toContain(`${PORTAL_BASE}/notifications`)
    expect(paths).toContain(`${PORTAL_BASE}/guide`)
  })
})

describe('portalScopeHref', () => {
  it('carries the scope onto an in-portal drill-down', () => {
    const href = portalScopeHref(`${PORTAL_BASE}/inspections/file`, FULL, { post: 'p1', shift: 'DS' })
    expect(href).toContain('sup=s1')
    expect(href).toContain('client=c1')
    expect(href).toContain('post=p1')
    expect(href).toContain('shift=DS')
  })

  it('lets `extra` override a same-named scope key', () => {
    const href = portalScopeHref(`${PORTAL_BASE}/roster`, { det: 'old' }, { det: 'new' })
    expect(href).toBe(`${PORTAL_BASE}/roster?det=new`)
  })

  it('drops a scope key when `extra` explicitly clears it', () => {
    const href = portalScopeHref(`${PORTAL_BASE}/roster`, { det: 'd1', sup: 's1' }, { det: undefined })
    expect(href).toBe(`${PORTAL_BASE}/roster?sup=s1`)
  })

  it('returns a bare path (no trailing "?") when nothing is scoped', () => {
    expect(portalScopeHref(`${PORTAL_BASE}/guide`, {})).toBe(`${PORTAL_BASE}/guide`)
  })

  it('ignores non-scope params on the source object', () => {
    const href = portalScopeHref(`${PORTAL_BASE}/roster`, { det: 'd1', filed: '1', start: '2026-01-01' })
    expect(href).toBe(`${PORTAL_BASE}/roster?det=d1`)
  })
})

describe('Portal Guide placement', () => {
  it('is pinned outside the scrolling top strip (never scrolls out of sight) and carries the scope', () => {
    expect(TOP_STRIP_TABS.map((t) => t.basePath)).not.toContain(`${PORTAL_BASE}/guide`)
    expect(GUIDE_TAB.basePath).toBe(`${PORTAL_BASE}/guide`)
    const href = portalTabHref(GUIDE_TAB, new URLSearchParams(FULL))
    for (const k of PORTAL_SCOPE_KEYS) expect(href).toContain(`${k}=`)
  })
  it('is also in the phone More sheet', () => {
    expect(MORE_TABS.map((t) => t.basePath)).toContain(`${PORTAL_BASE}/guide`)
  })
})

describe('Supervisor Guide placement', () => {
  const GUARD_GUIDE = '/dashboard/reports/guard/guide'
  it('is a More-sheet row right after Portal Guide, and the mobile label says Portal Guide', () => {
    const more = MORE_TABS.map((t) => t.basePath)
    const i = more.indexOf(`${PORTAL_BASE}/guide`)
    expect(i).toBeGreaterThan(-1)
    expect(more[i + 1]).toBe(GUARD_GUIDE)
    expect(MORE_TABS[i].label).toBe('Portal Guide')
    expect(MORE_TABS[i + 1].label).toBe('Supervisor Guide')
    expect(MORE_TABS[i + 1].group).toBe('more')
  })
  it('is off the desktop top strip and the primary bar', () => {
    expect(TOP_STRIP_TABS.map((t) => t.basePath)).not.toContain(GUARD_GUIDE)
    expect(BOTTOM_PRIMARY_TABS.map((t) => t.basePath)).not.toContain(GUARD_GUIDE)
  })
  it('still inherits the portal scope query (inert on the guide, but no special case), with the anchor after the query', () => {
    const tab = PORTAL_TABS.find((t) => t.basePath === GUARD_GUIDE)!
    expect(portalTabHref(tab, new URLSearchParams(FULL))).toBe(`${GUARD_GUIDE}?det=d1&dets=d1%2Cd2&sup=s1&client=c1&view=v1#for-supervisors`)
    expect(portalTabHref(tab, new URLSearchParams())).toBe(SUPERVISOR_GUIDE_HREF)
  })
  it('links to the supervisors anchor but keeps the bare path for highlight and the hide rule', () => {
    const tab = MORE_TABS.find((t) => t.label === 'Supervisor Guide')!
    expect(tab.href).toBe(SUPERVISOR_GUIDE_HREF)
    expect(tab.basePath).toBe(GUARD_GUIDE)
    expect(guideHiddenPaths(false)).toContain(tab.basePath)
  })
})

describe('guideHiddenPaths', () => {
  it('hides the Guard Guide path when the viewer may not see it, nothing otherwise', () => {
    expect(guideHiddenPaths(false)).toEqual(['/dashboard/reports/guard/guide'])
    expect(guideHiddenPaths(true)).toEqual([])
  })
})

describe('groups', () => {
  // Failure caught: a tab added or regrouped that no desktop group or phone heading renders (a lost page).
  it('every tab is in one group and reachable on desktop and phone', () => {
    const desktop = [...TOP_STRIP_TABS, GUIDE_TAB].map((t) => t.basePath)
    const phone = [...BOTTOM_PRIMARY_TABS, ...MORE_SECTIONS.flatMap((s) => s.tabs)].map((t) => t.basePath)
    for (const tab of PORTAL_TABS) {
      expect(tab.nav).toBeTruthy()
      if (tab.label !== 'Supervisor Guide') expect(desktop).toContain(tab.basePath)
      expect(phone.filter((p) => p === tab.basePath)).toHaveLength(1)
    }
    expect(MORE_SECTIONS.map((s) => s.label)).toEqual(['Guards', 'Duty Hours', 'Site Records', 'Help'])
  })
})

describe('where a header pick leaves you', () => {
  it.each([
    [`${PORTAL_BASE}`, PORTAL_BASE],
    [`${PORTAL_BASE}/dmc`, `${PORTAL_BASE}/dmc`],
    [`${PORTAL_BASE}/inspections/file`, `${PORTAL_BASE}/inspections`],
    [`${PORTAL_BASE}/daily-reports/2026-01-01/dar`, `${PORTAL_BASE}/daily-reports`],
    [`${PORTAL_BASE}/manhour-audits/trends`, `${PORTAL_BASE}/manhour-audits/trends`],
    [`${PORTAL_BASE}/guards/g1`, `${PORTAL_BASE}/roster`],
    [`${PORTAL_BASE}/unknown`, PORTAL_BASE],
  ])('%s', (from, to) => {
    expect(portalPickPath(from)).toBe(to)
  })

  it('a guard profile marks the Roster', () => {
    expect(isTabActive({ basePath: `${PORTAL_BASE}/roster` }, `${PORTAL_BASE}/guards/g1`)).toBe(true)
  })
})
