import { describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ canView: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', () => ({ canViewSection: (...a: unknown[]) => m.canView(...a) }))

import { canViewOldScans, OLD_SCANS_SECTION } from '../old-scans-access'

describe('canViewOldScans', () => {
  it('is the Human Resources section view rule, nothing broader', () => {
    expect(OLD_SCANS_SECTION).toBe('human-resources')
    const access = { marker: 'access' } as any
    m.canView.mockImplementation((_a: unknown, key: string) => key === 'human-resources')
    expect(canViewOldScans(access)).toBe(true)
    expect(m.canView).toHaveBeenCalledWith(access, 'human-resources')
  })
  it('a Deployment-view-only admin (or no access) cannot see Old Scans', () => {
    m.canView.mockImplementation((_a: unknown, key: string) => key === 'deployment')
    expect(canViewOldScans({} as any)).toBe(false)
    m.canView.mockReturnValue(false)
    expect(canViewOldScans(null)).toBe(false)
  })
})
