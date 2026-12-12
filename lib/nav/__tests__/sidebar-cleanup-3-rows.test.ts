import { describe, it, expect } from 'vitest'
import { NAV_SECTIONS, isGroup, allNavLinks, type NavGroupDef } from '@/lib/nav/admin-nav'
import { isNavLinkActive } from '@/lib/nav/active'
import { visibleNavLinks, type NavViewer } from '@/lib/nav/visibility'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

const OLD_SCANS = '/dashboard/admin/deployment/expiring-files?tab=old-scans'

const viewer = (over: Partial<NavViewer> = {}): NavViewer => ({
  roles: ['admin'], isAdmin: true, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true, canView: () => true, ...over,
})
const palette = (l: { palette?: false | { label?: string; keywords?: string[] } }) => (l.palette ? l.palette : undefined)
const group = (label: string): NavGroupDef => {
  const g = NAV_SECTIONS.flatMap((s) => s.entries).find((e): e is NavGroupDef => isGroup(e) && e.label === label)
  if (!g) throw new Error(`no group ${label}`)
  return g
}

describe('sidebar clean-up 3: Old Scans lives in 201 Files Audit for admins who see Deployment', () => {
  const HR_PAGE = '/dashboard/admin/human-resources/scan-retention'
  const only = (...sections: string[]) => viewer({ canView: (k) => sections.includes(k) })
  const sidebar = (v: NavViewer) => visibleNavLinks(v).map((x) => x.link.href)
  const cmdk = (v: NavViewer) => visibleNavLinks(v, { palette: true }).map((x) => x.link.href)

  it('Human Resources keeps its Old Scans row (hidden when Deployment is viewable) and highlight path; Deployment has no Old Scans entry', () => {
    const hr = group('Human Resources')
    const l = hr.items.find((x) => x.label === 'Old Scans')!
    expect(l.href).toBe(HR_PAGE)
    expect(l.gated).toBe(true)
    expect(l.hiddenWhenViewable).toBe('/dashboard/admin/deployment/expiring-files')
    expect(palette(l)?.label).toBe('Old Scans')
    expect(palette(l)?.keywords).toEqual(expect.arrayContaining(['201 scans', 'retention', 'old files', 'old scans']))
    expect(hr.paths).toContain(HR_PAGE)
    expect(group('Deployment').items.map((x) => x.label)).not.toContain('Old Scans')
    expect(allNavLinks().some((x) => x.href === OLD_SCANS)).toBe(false)
  })

  it('HR-only viewer: sees the HR row in the sidebar and in Cmd-K', () => {
    const v = only('human-resources')
    expect(sidebar(v)).toContain(HR_PAGE)
    expect(cmdk(v).filter((h) => h === HR_PAGE)).toHaveLength(1)
  })

  it('HR + Deployment viewer: no sidebar row, but Cmd-K lists the single entry', () => {
    const v = only('human-resources', 'deployment')
    expect(sidebar(v)).not.toContain(HR_PAGE)
    expect(cmdk(v).filter((h) => h === HR_PAGE)).toHaveLength(1)
    expect(cmdk(v)).not.toContain(OLD_SCANS)
  })

  it('Deployment-only viewer: sees neither in the sidebar nor in Cmd-K', () => {
    const v = only('deployment')
    expect(sidebar(v)).not.toContain(HR_PAGE)
    expect(cmdk(v)).not.toContain(HR_PAGE)
    expect(cmdk(v)).not.toContain(OLD_SCANS)
  })

  it('the HR row lights only on its own page; 201 Files Audit still lights on its page (any tab) and not on the HR page', () => {
    const row = allNavLinks().find((l) => l.href === HR_PAGE)!
    expect(isNavLinkActive(HR_PAGE, row)).toBe(true)
    const others = allNavLinks().filter((l) => l !== row && !l.paletteOnly && isNavLinkActive(HR_PAGE, l))
    expect(others.map((l) => l.label)).toEqual([])
    const audit = allNavLinks().find((l) => l.label === '201 Files Audit')!
    expect(isNavLinkActive('/dashboard/admin/deployment/expiring-files', audit)).toBe(true)
    expect(isNavLinkActive(HR_PAGE, audit)).toBe(false)
    expect(isNavLinkActive('/dashboard/admin/deployment/expiring-files', row)).toBe(false)
  })
})

describe('sidebar clean-up 3: Other Detachments inspection is a Sound-off & Inspection tab', () => {
  const SA = '/dashboard/reports/securityassistant'
  const DET = `${SA}/inspection/det`
  const lit = (p: string) => allNavLinks().filter((l) => !l.paletteOnly && isNavLinkActive(p, l)).map((l) => l.label)

  it('the Security Assistant group has no Inspection (Other Detachments) row', () => {
    expect(group('Security Assistant').items.map((l) => l.label)).not.toContain('Inspection (Other Detachments)')
  })

  it('has a palette-only Other Detachments Inspection entry pointing at the unchanged list URL', () => {
    const l = group('Security Assistant').items.find((x) => x.label === 'Other Detachments Inspection')!
    expect(l.href).toBe(DET)
    expect(l.href).toBe(INSPECTION_LIST_PATH.other_det)
    expect(l.paletteOnly).toBe(true)
    expect(palette(l)?.label).toBe('SA Other Detachments Inspection')
    expect(palette(l)?.keywords).toEqual(expect.arrayContaining(['inspection (other detachments)', 'other detachments', 'detachment inspection', 'inspection']))
    expect(visibleNavLinks(viewer(), { palette: true }).map((x) => x.link.href).filter((h) => h === DET)).toHaveLength(1)
    expect(visibleNavLinks(viewer()).map((x) => x.link.href)).not.toContain(DET)
  })

  it.each([DET, `${DET}/new`, `${DET}/0b6f0c1e-0000-4000-8000-000000000000`])('%s lights Sound-off & Inspection and not Other Activities', (p) => {
    const labels = lit(p)
    expect(labels).toContain('Sound-off & Inspection')
    expect(labels).not.toContain('Other Activities')
    expect(labels).not.toContain("McDonald's")
    expect(labels).not.toContain('Planet Sports')
  })

  it('Other Activities still lights on its own page', () => {
    expect(lit(`${SA}/inspection/other`)).toContain('Other Activities')
    expect(lit(`${SA}/inspection/other`)).not.toContain('Sound-off & Inspection')
  })

  it('the Security Assistant group still lights on det paths', () => {
    expect(group('Security Assistant').paths.some((p) => DET.startsWith(p))).toBe(true)
  })
})

describe('Resigning Guards row (#2607)', () => {
  const PAGE = '/dashboard/admin/deployment/resigning-guards'
  const sidebar = (v: NavViewer) => visibleNavLinks(v).map((x) => x.link.href)
  it('sits right after 201 Files Audit in Deployment, visible to a Deployment viewer, hidden from HR-only admins and from anyone without Deployment', () => {
    const labels = group('Deployment').items.map((x) => x.label)
    expect(labels.indexOf('Resigning Guards')).toBe(labels.indexOf('201 Files Audit') + 1)
    expect(sidebar(viewer({ canView: (k) => k === 'deployment' }))).toContain(PAGE)
    expect(sidebar(viewer({ canView: (k) => k === 'human-resources' }))).not.toContain(PAGE)
    expect(sidebar(viewer({ roles: ['supervisor'], isAdmin: false, canView: () => false }))).not.toContain(PAGE)
  })
})
