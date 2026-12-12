// lib/cmdk/__tests__/commands.test.ts
import { describe, it, expect, vi } from 'vitest'
import { ADMIN_COMMANDS, filterCommandsByAccess } from '../commands'

vi.mock('@/lib/admin-rbac/access', () => ({
  canEditSection: vi.fn(),
  canViewSection: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/sections', () => ({
  sectionKeyForPath: vi.fn(),
}))

import { canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { sectionKeyForPath } from '@/lib/admin-rbac/sections'

describe('filterCommandsByAccess', () => {
  it('always includes universal and account commands regardless of access', () => {
    vi.mocked(canEditSection).mockReturnValue(false)
    vi.mocked(canViewSection).mockReturnValue(false)
    vi.mocked(sectionKeyForPath).mockReturnValue('deployment')
    const filtered = filterCommandsByAccess(null, ADMIN_COMMANDS)
    expect(filtered.map((c) => c.id)).toContain('notif.inbox')
    expect(filtered.map((c) => c.id)).toContain('auth.sign-out')
    expect(filtered.map((c) => c.id)).toContain('help.shortcuts')
  })

  it('excludes write commands when canEditSection returns false', () => {
    vi.mocked(canEditSection).mockReturnValue(false)
    vi.mocked(canViewSection).mockReturnValue(true)
    vi.mocked(sectionKeyForPath).mockReturnValue('deployment')
    const filtered = filterCommandsByAccess(null, ADMIN_COMMANDS)
    expect(filtered.map((c) => c.id)).not.toContain('gm.file')
    expect(filtered.map((c) => c.id)).not.toContain('det.new')
  })

  it('excludes jump commands when canViewSection returns false', () => {
    vi.mocked(canEditSection).mockReturnValue(true)
    vi.mocked(canViewSection).mockReturnValue(false)
    vi.mocked(sectionKeyForPath).mockReturnValue('deployment')
    const filtered = filterCommandsByAccess(null, ADMIN_COMMANDS)
    expect(filtered.map((c) => c.id)).not.toContain('dmc.today')
    expect(filtered.map((c) => c.id)).not.toContain('dar.today')
  })

  it('includes write commands when canEditSection returns true', () => {
    vi.mocked(canEditSection).mockReturnValue(true)
    vi.mocked(canViewSection).mockReturnValue(true)
    vi.mocked(sectionKeyForPath).mockReturnValue('deployment')
    const filtered = filterCommandsByAccess(null, ADMIN_COMMANDS)
    expect(filtered.map((c) => c.id)).toContain('gm.file')
    expect(filtered.map((c) => c.id)).toContain('dmc.today')
  })
})
