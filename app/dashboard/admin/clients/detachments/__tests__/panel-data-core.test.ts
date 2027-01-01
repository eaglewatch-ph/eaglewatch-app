import { describe, it, expect, vi, beforeEach } from 'vitest'

// Catches (#2404 R1-B1): the saved-count store read (detachments: ds_count/ns_count/status/start_date) feeds the drawer's
// headcount breakdown now, so a failed read must fail the whole panel like its sibling required reads. Before the fix
// it silently dropped the stand-in and the drawer showed the real IDOF rows only (e.g. "1 guard, fully covered") while
// the pool figure still required the saved count.
const h = vi.hoisted(() => ({
  getCoverage: vi.fn(),
  loadMainOfficeId: vi.fn(),
  loadOverdueGuardIds: vi.fn(),
  loadPermanentCoverage: vi.fn(),
  loadEmployeePii: vi.fn(),
  // What the server's client answers for the site read (it carries the site phone).
  site: { data: null as unknown, error: null as unknown },
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table !== 'detachments') throw new Error(`unexpected server read of ${table}`)
      const q: unknown = new Proxy({}, {
        get: (_t, prop) => (prop === 'then' ? (res: (v: unknown) => unknown) => res(h.site) : () => q),
      })
      return q
    },
  }),
}))

vi.mock('@/lib/detachments/coverage', () => ({ getCoverageForDetachments: h.getCoverage }))
vi.mock('@/lib/staffing/on-duty-loaders', () => ({ loadMainOfficeId: h.loadMainOfficeId, loadOverdueGuardIds: h.loadOverdueGuardIds }))
vi.mock('@/lib/idof/permanent-coverage', () => ({ loadPermanentCoverage: h.loadPermanentCoverage }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: h.loadEmployeePii }))

import { loadDetachmentPanel } from '../panel-data-core'

const DET_ID = 'det-1'

// Every table resolves to an empty, error-free read except the ones the test overrides. `detachments` is answered by the
// server's client fake.
function fakeSupabase(overrides: Record<string, { data: unknown; error: unknown }> = {}) {
  h.site = overrides.detachments ?? { data: [], error: null }
  return {
    from: (table: string) => {
      if (table === 'detachments') throw new Error('unexpected read of detachments on the login client')
      const result = overrides[table] ?? { data: [], error: null, count: 0 }
      const q: any = new Proxy({}, {
        get: (_t, prop) => (prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => q),
      })
      return q
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.getCoverage.mockResolvedValue(new Map([[DET_ID, { kind: 'own', detachmentId: DET_ID, mainId: DET_ID, memberIds: [DET_ID], subIds: [], authorized: 4, onDuty: 1, incoming: 0, atom: { regDs: 2, regNs: 1, augDs: 1, augNs: 0 } }]]))
  h.loadMainOfficeId.mockResolvedValue('main-office')
  h.loadOverdueGuardIds.mockResolvedValue(new Set())
  h.loadPermanentCoverage.mockResolvedValue(new Set())
  h.loadEmployeePii.mockResolvedValue(new Map())
})

describe('loadDetachmentPanel — saved-count store read', () => {
  it('returns the panel when the store read succeeds (saved count becomes the stand-in)', async () => {
    const supabase = fakeSupabase({
      detachments: { data: { contact_number: null, ds_count: 2, ns_count: 1, status: 'single_post', start_date: '2026-01-01' }, error: null },
    })
    const res = await loadDetachmentPanel(supabase, DET_ID, '2026-10-05', false)
    expect(res).not.toBeNull()
    expect(res?.data.idof?.savedCount).toBe(true)
  })

  it('fails the panel load (null) when the store read errors, instead of showing the pre-rule figure', async () => {
    const supabase = fakeSupabase({ detachments: { data: null, error: { message: 'boom' } } })
    expect(await loadDetachmentPanel(supabase, DET_ID, '2026-10-05', false)).toBeNull()
  })
})
