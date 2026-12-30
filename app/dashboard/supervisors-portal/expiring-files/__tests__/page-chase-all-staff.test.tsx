import { beforeEach, describe, expect, it, vi } from 'vitest'

// The portal's Expired / Expiring chase grids list everyone in scope, including the site supervisor (employee_type 'supervisor'): the
// guards-only drop was rejected by the owner, so this pins that they stay.
const h = vi.hoisted(() => ({
  loadCopy: vi.fn(async (..._a: unknown[]) => [] as unknown[]),
  employees: [] as Array<Record<string, unknown>>,
  admin: { client: 'service-role' },
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin }))

vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdminPage: vi.fn(),
  getAuthUser: vi.fn(async () => ({ id: 'viewer-1' })),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }))
vi.mock('@/lib/supervisors-portal/scope', () => ({ resolveRosterScope: vi.fn() }))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectInChunks: vi.fn(async () => h.employees) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-09' }))
vi.mock('@/lib/doc201/read', () => ({
  getDoc201TypeMap: vi.fn(async () => new Map()),
  getDoc201EventTypeMap: vi.fn(async () => new Map()),
  getDoc201Freshness: vi.fn(async () => ({ newestImport: null, newestFileDate: null, types: [], lagging: [] })),
  getDoc201Records: vi.fn(async () => [
    { employeeId: 'g-1', docKey: 'nbi_clearance', expiryDate: '2026-10-01' },
    { employeeId: 'sup-1', docKey: 'nbi_clearance', expiryDate: '2026-10-01' },
  ]),
  getDoc201RenewedEvents: vi.fn(async () => []),
  getDoc201PendingSubmissions: vi.fn(async () => []),
  doc201WindowStartIso: () => '2026-10-10T00:00:00Z',
}))
vi.mock('@/lib/doc201/copy-status', () => ({ loadCopyStatusForGuards: h.loadCopy }))
vi.mock('../ExpiringFilesView', () => ({ default: () => null }))
vi.mock('@/components/supervisors-portal/EmptyState', () => ({ default: () => null }))

import Page from '../page'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { getDoc201Freshness } from '@/lib/doc201/read'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { resolveRosterScope } from '@/lib/supervisors-portal/scope'

const emp = (id: string, employee_type: string) => ({
  id, full_name: `Person ${id}`, guard_code: id, position: null, employee_type, detachment_id: 'd-1', detachments: { name: 'Alpha' },
})

async function renderProps() {
  const top = (await Page({ searchParams: Promise.resolve({}) })) as any
  const content = top.props.children
  const view = (await content.type(content.props)) as any
  return view.props as { expiredRows: Array<{ guard: { id: string } }>; expiringRows: unknown[] }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.employees = [emp('g-1', 'guard'), emp('sup-1', 'supervisor')]
  vi.mocked(requireSupervisorOrAdminPage).mockResolvedValue({} as never)
  vi.mocked(resolveRosterScope).mockReturnValue({ ok: true, scopeIds: ['d-1'], combinedMode: false, effectiveIsAdmin: false } as never)
})

describe('supervisors-portal expiring-files page chase rows', () => {
  it('lists the site supervisor as well as the guard in the expired chase rows', async () => {
    const props = await renderProps()
    expect(props.expiredRows.map((r) => r.guard.id)).toEqual(['g-1', 'sup-1'])
  })

  it('asks for the supervisor\'s copy badges too', async () => {
    await renderProps()
    expect(h.loadCopy.mock.calls[0][1]).toEqual(['g-1', 'sup-1'])
  })

  // Catches: the freshness line going blank for a supervisor, or the service-role read running for a site outside their scope.
  it('reads freshness with the service role, and not at all for an out-of-scope site', async () => {
    await renderProps()
    expect(vi.mocked(getDoc201Freshness).mock.calls).toEqual([[h.admin]])
    vi.mocked(getDoc201Freshness).mockClear()
    vi.mocked(resolveRosterScope).mockReturnValue({ ok: false, title: 'No access', body: 'Not your site.' } as never)
    const refused = (await Page({ searchParams: Promise.resolve({ det: 'd-other' }) })) as any
    expect(refused.type).toBe(EmptyState)
    expect(getDoc201Freshness).not.toHaveBeenCalled()
  })
})
