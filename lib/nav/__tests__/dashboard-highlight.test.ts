import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DASHBOARD_DRILLDOWN_PREFIXES, NAV_SECTIONS, isGroup, type NavLink } from '../admin-nav'
import { isNavLinkActive } from '../active'

const links: NavLink[] = NAV_SECTIONS.flatMap((s) => s.entries).flatMap((e) => (isGroup(e) ? e.items : [e]))
const dashboard = links.find((l) => l.label === 'Dashboard')!
const sidebarLinks = links.filter((l) => !l.paletteOnly && l !== dashboard)

describe('Dashboard sidebar highlight', () => {
  it('is lit on the dashboard itself and its drill-downs', () => {
    expect(isNavLinkActive('/dashboard/admin', dashboard)).toBe(true)
    expect(isNavLinkActive('/dashboard/admin/anomalies/silent-detachments', dashboard)).toBe(true)
    expect(isNavLinkActive('/dashboard/admin/ops/orphan-sa', dashboard)).toBe(true)
  })

  it('is NOT lit on any page that has its own sidebar item', () => {
    const wronglyLit = sidebarLinks
      .map((l) => l.href.split('?')[0])
      .filter((h) => h.startsWith('/dashboard/admin/') && isNavLinkActive(h, dashboard))
    expect(wronglyLit).toEqual([])
  })

  it('every drill-down prefix is a real folder with no sidebar item of its own', () => {
    for (const p of DASHBOARD_DRILLDOWN_PREFIXES) {
      expect(fs.existsSync(path.join(process.cwd(), 'app', p))).toBe(true)
      expect(sidebarLinks.some((l) => l.href === p || l.href.startsWith(p + '/'))).toBe(false)
    }
  })
})
