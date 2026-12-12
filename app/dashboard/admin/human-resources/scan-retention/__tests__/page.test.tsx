import { beforeEach, describe, expect, it, vi } from 'vitest'

// HR Old Scans page: admins who can also see Deployment go to the 201 Files Audit tab; HR-only admins keep this page (h1).
const h = vi.hoisted(() => ({ deployment: false, redirect: vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`) }) }))
vi.mock('next/navigation', () => ({ redirect: h.redirect }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({}),
  canViewSection: (_a: unknown, key: string) => key === 'deployment' && h.deployment,
}))
vi.mock('@/components/doc201/OldScansPanel', () => ({ default: () => null }))

import Page, { metadata } from '../page'

beforeEach(() => { h.deployment = false; h.redirect.mockClear() })

describe('HR Old Scans page', () => {
  it('keeps the title', () => {
    expect(metadata.title).toBe('Old Scans')
  })

  it('HR-only viewer: renders the panel with an h1 heading, no redirect', async () => {
    const el = (await Page()) as any
    expect(h.redirect).not.toHaveBeenCalled()
    expect(el.props.children.props.headingLevel).toBe('h1')
  })

  it('viewer who also sees Deployment: redirected to the 201 Files Audit Old Scans tab', async () => {
    h.deployment = true
    await expect(Page()).rejects.toThrow('REDIRECT:/dashboard/admin/deployment/expiring-files?tab=old-scans')
  })
})
