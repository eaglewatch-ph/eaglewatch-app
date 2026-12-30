import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Content server component loads hard / soft copy badges for EVERY guard in the supervisor's coverage, so a guard who is on none
// of the Expired / Expiring / Pending lists (only on Newly Renewed) still gets badges, and a failed read hides them (never "missing").
const h = vi.hoisted(() => ({
  loadCopy: vi.fn(),
  employees: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdminPage: vi.fn(),
  getAuthUser: vi.fn(async () => ({ id: 'viewer-1' })),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }))
vi.mock('@/lib/supervisors-portal/scope', () => ({ resolveRosterScope: vi.fn() }))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectInChunks: vi.fn(async () => h.employees) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-09' }))
vi.mock('@/lib/doc201/read', () => ({
  getDoc201TypeMap: vi.fn(async () => new Map()),
  getDoc201EventTypeMap: vi.fn(async () => new Map()),
  getDoc201Freshness: vi.fn(async () => ({ newestImport: null, newestFileDate: null, types: [], lagging: [] })),
  getDoc201Records: vi.fn(async () => []),
  getDoc201RenewedEvents: vi.fn(async () => []),
  getDoc201PendingSubmissions: vi.fn(async () => []),
  doc201WindowStartIso: () => '2026-10-10T00:00:00Z',
}))
vi.mock('@/lib/doc201/copy-status', () => ({ loadCopyStatusForGuards: h.loadCopy }))
vi.mock('../ExpiringFilesView', () => ({ default: () => null }))
vi.mock('@/components/supervisors-portal/EmptyState', () => ({ default: () => null }))

import Page from '../page'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { resolveRosterScope } from '@/lib/supervisors-portal/scope'

const emp = (id: string) => ({ id, full_name: `Guard ${id}`, guard_code: id, position: null, detachment_id: 'd-1', detachments: { name: 'Alpha' } })
const copyRow = (employee_id: string) => ({ employee_id, doc_key: 'nbi_clearance', lane: 'current' })

/** Run the page, then the inner Content component its Suspense wraps; returns the props handed to ExpiringFilesView. */
async function renderProps() {
  const top = (await Page({ searchParams: Promise.resolve({}) })) as any
  const content = top.props.children
  const view = (await content.type(content.props)) as any
  return view.props as { copyByCell: Record<string, unknown[]> }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.employees = [emp('g-listed'), emp('g-quiet'), emp('g-quiet-2')]
  vi.mocked(requireSupervisorOrAdminPage).mockResolvedValue({} as never)
  vi.mocked(resolveRosterScope).mockReturnValue({ ok: true, scopeIds: ['d-1'], combinedMode: false, effectiveIsAdmin: false } as never)
})

describe('supervisors-portal expiring-files page copy badges', () => {
  it('asks for every guard in the coverage, including guards on none of the three lists', async () => {
    h.loadCopy.mockResolvedValue([copyRow('g-quiet')])
    const props = await renderProps()
    // No records / pending submissions exist, so NO guard is on a list; the old code asked for zero ids.
    expect(h.loadCopy).toHaveBeenCalledTimes(1)
    expect(h.loadCopy.mock.calls[0][1]).toEqual(['g-listed', 'g-quiet', 'g-quiet-2'])
    expect(h.loadCopy.mock.calls[0][2]).toBe('2026-11-09')
    expect(Object.keys(props.copyByCell)).toEqual(['g-quiet:nbi_clearance'])
  })

  it('a failed badge read hides the badges instead of inventing "missing"', async () => {
    h.loadCopy.mockRejectedValue(new Error('rpc down'))
    const props = await renderProps()
    expect(props.copyByCell).toEqual({})
  })
})
