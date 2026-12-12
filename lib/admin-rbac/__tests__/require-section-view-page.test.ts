import { describe, it, expect, vi, beforeEach } from 'vitest'

type Access = { isAdmin: boolean; isActive?: boolean; roles: string[] }
const h = vi.hoisted(() => ({ access: null as null | { isAdmin: boolean; isActive?: boolean; roles: string[] }, canView: true }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => { throw { digest: `NEXT_REDIRECT;replace;${url};307;` } }),
}))
vi.mock('../access', () => ({
  getAdminAccess: vi.fn(async () => h.access),
  canViewSection: vi.fn(() => h.canView),
  canEditSection: vi.fn(() => true),
  canEditSettings: vi.fn(() => true),
}))

import { requireSectionViewPage, requireSectionView, passesSectionView } from '../require'
import { canViewSection } from '../access'

beforeEach(() => { h.access = null; h.canView = true; vi.clearAllMocks() })

describe('requireSectionViewPage', () => {
  it('no session → /login', async () => {
    await expect(requireSectionViewPage('reports-sa')).rejects.toMatchObject({ digest: expect.stringContaining(';/login;') })
  })
  it('admin without view on the section → /dashboard', async () => {
    h.access = { isAdmin: true, isActive: true, roles: ['admin'] }; h.canView = false
    await expect(requireSectionViewPage('reports-sa')).rejects.toMatchObject({ digest: expect.stringContaining(';/dashboard;') })
    expect(canViewSection).toHaveBeenCalledWith(h.access, 'reports-sa')
  })
  it('admin with view → returns the access', async () => {
    h.access = { isAdmin: true, isActive: true, roles: ['admin'] }
    await expect(requireSectionViewPage('reports-admin')).resolves.toBe(h.access)
  })
  it('sa + admin with NO view on reports-sa passes (owner decision 2026-10-07)', async () => {
    h.access = { isAdmin: true, isActive: true, roles: ['sa', 'admin'] }; h.canView = false
    await expect(requireSectionViewPage('reports-sa')).resolves.toBe(h.access)
  })
  it('sa + admin with no view on reports-admin is still redirected (the bypass is reports-sa only)', async () => {
    h.access = { isAdmin: true, isActive: true, roles: ['sa', 'admin'] }; h.canView = false
    await expect(requireSectionViewPage('reports-admin')).rejects.toMatchObject({ digest: expect.stringContaining(';/dashboard;') })
  })
  it('non-admin (SA / supervisor) passes without a classification check', async () => {
    h.access = { isAdmin: false, isActive: true, roles: ['sa', 'supervisor'] }; h.canView = false
    await expect(requireSectionViewPage('reports-sa')).resolves.toBe(h.access)
    expect(canViewSection).not.toHaveBeenCalled()
  })
})

describe('passesSectionView', () => {
  const as = (a: Access) => a as unknown as Parameters<typeof passesSectionView>[0]
  it('sa + admin without view on reports-sa → true', () => {
    h.canView = false
    expect(passesSectionView(as({ isAdmin: true, isActive: true, roles: ['sa', 'admin'] }), 'reports-sa')).toBe(true)
  })
  it('sa + admin without view on reports-admin → false', () => {
    h.canView = false
    expect(passesSectionView(as({ isAdmin: true, isActive: true, roles: ['sa', 'admin'] }), 'reports-admin')).toBe(false)
  })
  it('plain admin without view → false, on either section', () => {
    h.canView = false
    expect(passesSectionView(as({ isAdmin: true, isActive: true, roles: ['admin'] }), 'reports-sa')).toBe(false)
    expect(passesSectionView(as({ isAdmin: true, isActive: true, roles: ['admin'] }), 'reports-admin')).toBe(false)
  })
  it('admin with view → true', () => {
    h.canView = true
    expect(passesSectionView(as({ isAdmin: true, isActive: true, roles: ['admin'] }), 'reports-admin')).toBe(true)
  })
  it('non-admin → true without a classification check', () => {
    h.canView = false
    expect(passesSectionView(as({ isAdmin: false, isActive: true, roles: ['supervisor'] }), 'reports-admin')).toBe(true)
    expect(canViewSection).not.toHaveBeenCalled()
  })
})

describe('requireSectionView (action form) shares the predicate', () => {
  it('admits sa + admin on reports-sa without a classification', async () => {
    h.access = { isAdmin: true, isActive: true, roles: ['sa', 'admin'] }; h.canView = false
    await expect(requireSectionView('reports-sa')).resolves.toEqual({ ok: true, access: h.access })
  })
  it('still refuses sa + admin on reports-admin', async () => {
    h.access = { isAdmin: true, isActive: true, roles: ['sa', 'admin'] }; h.canView = false
    await expect(requireSectionView('reports-admin')).resolves.toMatchObject({ ok: false })
  })
  it('still refuses a plain admin without view; non-admin passes; no session fails', async () => {
    h.access = { isAdmin: true, isActive: true, roles: ['admin'] }; h.canView = false
    await expect(requireSectionView('reports-sa')).resolves.toMatchObject({ ok: false })
    h.access = { isAdmin: false, isActive: true, roles: ['sa'] }
    await expect(requireSectionView('reports-sa')).resolves.toMatchObject({ ok: true })
    h.access = null
    await expect(requireSectionView('reports-sa')).resolves.toEqual({ ok: false, error: 'Not signed in' })
  })
})
