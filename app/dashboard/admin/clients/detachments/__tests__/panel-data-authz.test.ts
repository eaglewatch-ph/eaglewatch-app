import { describe, it, expect, vi, beforeEach } from 'vitest'

// getDetachmentPanelData / getDetachmentCommandData reach the service-role client through loadDetachmentPanel
// (supervisor contact numbers via loadEmployeePii), so the section gate alone is not enough: canViewSection also
// admits a profile with admin_classifications but no admin role.
const h = vi.hoisted(() => ({
  getAdminAccess: vi.fn(),
  canViewSection: vi.fn(),
  loadDetachmentPanel: vi.fn(),
  createClient: vi.fn(),
  getDelta: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: h.getAdminAccess, canViewSection: h.canViewSection }))
vi.mock('@/lib/supabase/server', () => ({ createClient: h.createClient }))
vi.mock('../panel-data-core', () => ({ loadDetachmentPanel: h.loadDetachmentPanel }))
vi.mock('@/lib/detachment-health/period-delta', () => ({ getDetachmentManhourDeltaPeriod: h.getDelta }))

import { getDetachmentPanelData } from '../panel-data'
import { getDetachmentCommandData } from '../command-drawer-data'

const ADMIN = { isAdmin: true }
const CLASSIFIED_NON_ADMIN = { isAdmin: false }

function emptyQuery() {
  const q: any = {
    select: () => q, eq: () => q, is: () => q, gte: () => q, order: () => q, limit: () => q,
    then: (res: (v: unknown) => unknown) => res({ data: [], error: null }),
  }
  return q
}

beforeEach(() => {
  vi.clearAllMocks()
  h.getAdminAccess.mockResolvedValue(ADMIN)
  h.canViewSection.mockReturnValue(true)
  h.createClient.mockResolvedValue({ from: () => emptyQuery() })
  h.loadDetachmentPanel.mockResolvedValue({ data: { marker: 'panel' }, entry: { kind: 'pooled', mainName: 'Main' } })
  h.getDelta.mockResolvedValue(null)
})

describe.each([
  ['getDetachmentPanelData', () => getDetachmentPanelData('det-1')],
  ['getDetachmentCommandData', () => getDetachmentCommandData('det-1')],
])('%s', (_name, call) => {
  it('lets an admin with clients view reach the panel loader', async () => {
    await call()
    expect(h.loadDetachmentPanel).toHaveBeenCalledTimes(1)
  })

  it('refuses a non-admin who only holds the section via classifications: nothing is loaded', async () => {
    h.getAdminAccess.mockResolvedValue(CLASSIFIED_NON_ADMIN)
    expect(await call()).toBeNull()
    expect(h.loadDetachmentPanel).not.toHaveBeenCalled()
    expect(h.createClient).not.toHaveBeenCalled()
  })

  it('refuses a signed-out caller and an admin without clients view', async () => {
    h.getAdminAccess.mockResolvedValue(null)
    expect(await call()).toBeNull()
    h.getAdminAccess.mockResolvedValue(ADMIN)
    h.canViewSection.mockReturnValue(false)
    expect(await call()).toBeNull()
    expect(h.loadDetachmentPanel).not.toHaveBeenCalled()
  })
})
