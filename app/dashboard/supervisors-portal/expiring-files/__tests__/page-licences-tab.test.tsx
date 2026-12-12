import { beforeEach, describe, expect, it, vi } from 'vitest'

// ?tab=licences renders the Licences view (after the page's own scope check) and never builds the grid data.
const h = vi.hoisted(() => ({ selectInChunks: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: vi.fn(), getAuthUser: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }))
vi.mock('@/lib/supervisors-portal/scope', () => ({ resolveRosterScope: vi.fn() }))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectInChunks: h.selectInChunks }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-14' }))
vi.mock('@/lib/doc201/read', () => ({}))
vi.mock('@/lib/doc201/copy-status', () => ({ loadCopyStatusForGuards: vi.fn() }))
vi.mock('../ExpiringFilesView', () => ({ default: () => null }))
vi.mock('../licences/SupervisorLicencesView', () => ({ default: () => null }))
vi.mock('@/components/supervisors-portal/EmptyState', () => ({ default: () => null }))

import Page from '../page'
import SupervisorLicencesView from '../licences/SupervisorLicencesView'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { resolveRosterScope } from '@/lib/supervisors-portal/scope'

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requireSupervisorOrAdminPage).mockResolvedValue({} as never)
  vi.mocked(resolveRosterScope).mockReturnValue({ ok: true, scopeIds: ['d-1'], combinedMode: false, effectiveIsAdmin: false } as never)
})

describe('expiring-files page tab=licences', () => {
  it('renders the Licences view with the URL params and the server PHT day', async () => {
    const top = (await Page({ searchParams: Promise.resolve({ tab: 'licences', window: 'expired', det: 'd-1' }) })) as any
    const view = top.props.children
    expect(view.type).toBe(SupervisorLicencesView)
    expect(view.props).toMatchObject({ today: '2026-11-14', sp: { tab: 'licences', window: 'expired', det: 'd-1' } })
    expect(h.selectInChunks).not.toHaveBeenCalled()
  })

  it('a refused scope still stops before the Licences view', async () => {
    vi.mocked(resolveRosterScope).mockReturnValue({ ok: false, title: 'Access denied', body: 'x' } as never)
    const top = (await Page({ searchParams: Promise.resolve({ tab: 'licences' }) })) as any
    expect(top.type).not.toBe(undefined)
    expect(top.props.children?.type).not.toBe(SupervisorLicencesView)
  })
})
