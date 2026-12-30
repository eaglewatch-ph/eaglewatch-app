// The portal's copy of the incident list must refuse whoever the SA page refuses.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const gate = vi.hoisted(() => ({ section: vi.fn(), portal: vi.fn(async () => ({ isAdmin: false, detachments: [] })), roles: [] as string[], read: vi.fn() }))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdminPage: gate.portal,
  getAuthUser: async () => ({ id: 'u1' }),
  findEmployeeIdForUser: gate.read,
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: gate.section, requireSectionEdit: async () => ({ ok: false }) }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect:${to}`) } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { roles: gate.roles, status: 'active' } }) }) }) }) }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))

import PortalPage from '../page'
import CriticalIncidentList from '@/app/dashboard/reports/securityassistant/critical-incident/CriticalIncidentList'

async function open() {
  const el = (await PortalPage({ searchParams: Promise.resolve({}) })) as React.ReactElement<Record<string, string>>
  expect(el.type).toBe(CriticalIncidentList)
  return CriticalIncidentList(el.props)
}

beforeEach(() => {
  gate.section.mockReset()
  gate.read.mockReset()
  gate.roles = ['guard']
})

describe('portal critical incidents gate', () => {
  it('runs the SA page section gate: a viewer it refuses reads nothing', async () => {
    gate.section.mockRejectedValue(new Error('redirect:/dashboard/admin'))
    await expect(open()).rejects.toThrow('redirect:/dashboard/admin')
    expect(gate.section).toHaveBeenCalledWith('reports-sa')
    expect(gate.read).not.toHaveBeenCalled()
  })

  it('runs the SA page role check', async () => {
    await expect(open()).rejects.toThrow('redirect:/dashboard')
    expect(gate.read).not.toHaveBeenCalled()
  })
})
