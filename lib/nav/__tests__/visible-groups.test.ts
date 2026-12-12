// lib/nav/__tests__/visible-groups.test.ts
import { describe, expect, it } from 'vitest'
import { NAV_SECTIONS, isGroup } from '@/lib/nav/admin-nav'
import { isGroupVisible, isSectionVisible, visibleGroupDescriptors, type NavViewer } from '@/lib/nav/visibility'

const viewer = (over: Partial<NavViewer>): NavViewer => ({
  roles: [], isAdmin: false, isSuperAdmin: false, arrivalEnabled: true, guideVisible: true, canView: () => false, ...over,
})

describe('visibleGroupDescriptors', () => {
  it('a super admin sees every group, in nav order', () => {
    const all = NAV_SECTIONS.flatMap((s) => s.entries.filter(isGroup).map((g) => g.label))
    const v = viewer({ roles: ['admin', 'super_admin'] as never, isAdmin: true, isSuperAdmin: true, canView: () => true })
    expect(visibleGroupDescriptors(v).map((g) => g.label)).toEqual(all)
  })

  it('matches the sidebar rule group by group for an SA', () => {
    const v = viewer({ roles: ['sa'] as never })
    const expected = NAV_SECTIONS.filter((s) => isSectionVisible(s, v))
      .flatMap((s) => s.entries.filter(isGroup).filter((g) => isGroupVisible(g, v)).map((g) => g.label))
    expect(visibleGroupDescriptors(v).map((g) => g.label)).toEqual(expected)
    expect(expected.length).toBeGreaterThan(0)
  })

  it('a guard-only viewer sees fewer groups than an admin', () => {
    const guard = visibleGroupDescriptors(viewer({ roles: ['guard'] as never }))
    const admin = visibleGroupDescriptors(viewer({ roles: ['admin'] as never, isAdmin: true, canView: () => true }))
    expect(guard.length).toBeLessThan(admin.length)
  })

  it('drops Arrival paths from a group while the kill-switch is off, keeps them when on', () => {
    // Find a group whose paths include a requiresArrival link's href.
    const g = NAV_SECTIONS.flatMap((s) => s.entries.filter(isGroup))
      .find((x) => x.items.some((i) => i.requiresArrival && x.paths.includes(i.href)))
    expect(g, 'fixture: some group must carry an Arrival path').toBeTruthy()
    const arrivalHref = g!.items.find((i) => i.requiresArrival && g!.paths.includes(i.href))!.href
    const base = { roles: ['admin', 'super_admin'] as never, isAdmin: true, isSuperAdmin: true, canView: () => true }
    const on = visibleGroupDescriptors(viewer({ ...base, arrivalEnabled: true })).find((d) => d.label === g!.label)!
    const off = visibleGroupDescriptors(viewer({ ...base, arrivalEnabled: false })).find((d) => d.label === g!.label)
    expect(on.paths).toContain(arrivalHref)
    expect(off?.paths ?? []).not.toContain(arrivalHref)
  })

  it('a non-admin sees no group from an admin-audience section, even if canView would admit every key', () => {
    const adminLabels = NAV_SECTIONS.filter((s) => s.audience === 'admin')
      .flatMap((s) => s.entries.filter(isGroup).map((g) => g.label))
    expect(adminLabels.length, 'fixture: admin-audience sections must hold groups').toBeGreaterThan(0)
    const v = viewer({ roles: ['guard', 'supervisor', 'sa'] as never, isAdmin: false, canView: () => true })
    const labels = visibleGroupDescriptors(v).map((g) => g.label)
    expect(labels.length).toBeGreaterThan(0)
    for (const l of adminLabels) expect(labels).not.toContain(l)
  })
})
