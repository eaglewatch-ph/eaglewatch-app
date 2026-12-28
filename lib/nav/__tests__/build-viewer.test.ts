import { describe, expect, it } from 'vitest'
import type { AdminAccess } from '@/lib/admin-rbac/access'
import { buildNavViewer } from '@/lib/nav/build-viewer'
import { visibleNavLinks } from '@/lib/nav/visibility'
import { pagesForNav } from '@/lib/cmdk/pages'

const access = (over: Partial<AdminAccess> = {}): AdminAccess => ({
  userId: 'u1', roles: ['admin'], isSuperAdmin: false, isDepartmentManager: false, isAdmin: true,
  isActive: true, classifications: [], managerClassifications: [], restrictions: new Set(), ...over,
})

describe('buildNavViewer', () => {
  it('derives isAdmin / isSuperAdmin from the roles and passes the kill-switch through', () => {
    const v = buildNavViewer({ roles: ['admin', 'super_admin'], access: access(), arrivalEnabled: false, guideEnabled: false })
    expect(v).toMatchObject({ roles: ['admin', 'super_admin'], isAdmin: true, isSuperAdmin: true, arrivalEnabled: false })
    const g = buildNavViewer({ roles: ['guard'], access: null, arrivalEnabled: true, guideEnabled: false })
    expect(g).toMatchObject({ isAdmin: false, isSuperAdmin: false, arrivalEnabled: true })
  })

  it('guideVisible is the switch OR the admin tier', () => {
    const vis = (roles: string[], guideEnabled: boolean, acc: AdminAccess | null = null) =>
      buildNavViewer({ roles: roles as never, access: acc, arrivalEnabled: true, guideEnabled }).guideVisible
    expect(vis(['guard'], false)).toBe(false)
    expect(vis(['supervisor', 'guard'], false)).toBe(false)
    expect(vis(['sa', 'supervisor', 'guard'], false)).toBe(false)
    expect(vis(['guard'], true)).toBe(true)
    expect(vis(['admin'], false, access())).toBe(true)
    expect(vis(['department_manager'], false, access({ roles: ['department_manager'] }))).toBe(true)
    expect(vis(['admin'], true, access())).toBe(true)
  })

  it('treats a Department Manager or Super Admin without the literal admin role as an admin', () => {
    for (const roles of [['department_manager'], ['super_admin']] as const) {
      const v = buildNavViewer({ roles: [...roles], access: access({ roles: [...roles] }), arrivalEnabled: true, guideEnabled: false })
      expect(v.isAdmin).toBe(true)
    }
    for (const roles of [['supervisor'], ['sa'], ['guard']] as const) {
      expect(buildNavViewer({ roles: [...roles], access: null, arrivalEnabled: true, guideEnabled: false }).isAdmin).toBe(false)
    }
  })

  it('canView is always false without an access snapshot (non-admin)', () => {
    const v = buildNavViewer({ roles: ['supervisor'], access: null, arrivalEnabled: true, guideEnabled: false })
    expect(v.canView('deployment')).toBe(false)
  })

  it('canView follows the snapshot, with the reports-sa exception only for an admin holding sa', () => {
    const restrictions = new Set(['deployment:reports-sa:all'])
    const classifications = ['deployment'] as never
    const plain = buildNavViewer({ roles: ['admin'], access: access({ classifications, restrictions }), arrivalEnabled: true, guideEnabled: false })
    expect(plain.canView('deployment')).toBe(true)
    expect(plain.canView('reports-sa')).toBe(false)
    const withSa = buildNavViewer({
      roles: ['admin', 'sa'],
      access: access({ roles: ['admin', 'sa'], classifications, restrictions }),
      arrivalEnabled: true,
      guideEnabled: false,
    })
    expect(withSa.canView('reports-sa')).toBe(true)
  })
})

// Issue #435: the approvals page sends non-deciders away, so a menu row or Cmd-K jump for them is a dead link.
describe('7th-Day Approvals row is for deciders only', () => {
  const APPROVALS = '/dashboard/reports/securityassistant/seven-day-approvals'
  const menus = (over: Partial<AdminAccess>) => {
    const acc = access({ classifications: ['deployment'] as AdminAccess['classifications'], ...over })
    const v = buildNavViewer({ roles: acc.roles as never, access: acc, arrivalEnabled: true, guideEnabled: false })
    return { sidebar: visibleNavLinks(v).map((o) => o.link.href), palette: pagesForNav(v).map((p) => p.href) }
  }

  it.each<[string, Partial<AdminAccess>]>([
    ['a full-access admin', {}],
    ['a super admin', { roles: ['super_admin'], isSuperAdmin: true, classifications: [] }],
  ])('shows it to %s', (_name, over) => {
    const { sidebar, palette } = menus(over)
    expect(sidebar).toContain(APPROVALS)
    expect(palette).toContain(APPROVALS)
  })

  it.each<[string, Partial<AdminAccess>]>([
    ['a write-restricted admin', { restrictions: new Set(['deployment:reports-sa:write']) }],
    ['a barred admin who is also an SA', { roles: ['admin', 'sa'], restrictions: new Set(['deployment:reports-sa:all']) }],
    ['a read-barred admin who is also an SA', { roles: ['admin', 'sa'], restrictions: new Set(['deployment:reports-sa:read']) }],
  ])('hides it from %s, keeping the other SA rows', (_name, over) => {
    const { sidebar, palette } = menus(over)
    expect(sidebar).not.toContain(APPROVALS)
    expect(palette).not.toContain(APPROVALS)
    expect(sidebar).toContain('/dashboard/reports/securityassistant/soundoff')
    expect(palette).toContain('/dashboard/reports/securityassistant/soundoff')
  })
})
