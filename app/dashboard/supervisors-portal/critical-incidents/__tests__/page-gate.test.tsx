// The portal's copy of the incident list must refuse whoever the SA page refuses.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const gate = vi.hoisted(() => ({ section: vi.fn(), portal: vi.fn(async () => ({ isAdmin: false, detachments: [] })), roles: [] as string[], read: vi.fn() }))
vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdminPage: gate.portal,
  getAuthUser: async () => ({ id: 'u1' }),
  findEmployeeIdForUser: gate.read,
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: gate.section, requireSectionEdit: async () => ({ ok: false }) }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect:${to}`) },
  usePathname: () => '/dashboard/supervisors-portal/critical-incidents',
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: { roles: gate.roles, status: 'active' } }) }) }) }) }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))

import { renderToString } from 'react-dom/server'
import PortalPage from '../page'
import CriticalIncidentTabBar from '@/components/nav/CriticalIncidentTabBar'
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

describe('portal critical incidents sub-tab', () => {
  // Failure caught: pressing "Incidents" wiping the header's site and supervisor for every other tab.
  it('keeps the portal scope and stays highlighted', async () => {
    const el = (await PortalPage({ searchParams: Promise.resolve({ det: 'd1', sup: 's1', case: 'x' }) })) as React.ReactElement<Record<string, string>>
    const html = renderToString(<CriticalIncidentTabBar incidentsHref={el.props.incidentsHref} />)
    expect(html).toContain('href="/dashboard/supervisors-portal/critical-incidents?det=d1&amp;sup=s1"')
    expect(html).toContain('aria-current="page"')
  })
})
