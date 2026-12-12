import { describe, expect, it } from 'vitest'
import { NAV_SECTIONS, isGroup, type NavLink } from '../admin-nav'
import { REPORT_TOOLS_TABS, reportToolsTabForPath, visibleReportToolsTabs } from '../report-tools'

const ids = (tabs: { id: string }[]) => tabs.map((t) => t.id)

describe('Report Tools hub', () => {
  it('shows Sound-off Duplicates to super admins only', () => {
    expect(ids(visibleReportToolsTabs({ isSuperAdmin: true }))).toEqual(['share-links', 'ci-email-coverage', 'soundoff-duplicates'])
    expect(ids(visibleReportToolsTabs({ isSuperAdmin: false }))).toEqual(['share-links', 'ci-email-coverage'])
  })

  it('the Report Tools item and its Sound-off Duplicates tab carry the likely-duplicates badge', () => {
    const mgmt = NAV_SECTIONS.flatMap((s) => s.entries).filter(isGroup).find((g) => g.label === 'Management')!
    expect(mgmt.items.find((i: NavLink) => i.label === 'Report Tools')?.badgeSource).toBe('likelySoundoffDuplicates')
    expect(REPORT_TOOLS_TABS.filter((t) => t.badge).map((t) => [t.id, t.badge])).toEqual([['soundoff-duplicates', 'likelySoundoffDuplicates']])
  })

  it('resolves the active tab from the pathname, including sub-paths', () => {
    expect(reportToolsTabForPath('/dashboard/admin/reports/share-links')).toBe('share-links')
    expect(reportToolsTabForPath('/dashboard/admin/reports/ci-email-coverage/export')).toBe('ci-email-coverage')
    expect(reportToolsTabForPath('/dashboard/admin/soundoff-duplicates')).toBe('soundoff-duplicates')
    expect(reportToolsTabForPath('/dashboard/admin/reports/share-links-old')).toBeNull()
    expect(reportToolsTabForPath('/dashboard/admin/reports/post-inspections')).toBeNull()
  })

  it('the sidebar item opens the first tab and highlights on every tab', () => {
    const mgmt = NAV_SECTIONS.flatMap((s) => s.entries).filter(isGroup).find((g) => g.label === 'Management')!
    const item = mgmt.items.find((i: NavLink) => i.label === 'Report Tools')!
    expect(item.href).toBe(REPORT_TOOLS_TABS[0].href)
    const covered = [item.href, ...(item.matchPrefixes ?? [])]
    for (const t of REPORT_TOOLS_TABS) {
      expect(covered).toContain(t.href)
      expect(mgmt.paths).toContain(t.href)
    }
  })
})
