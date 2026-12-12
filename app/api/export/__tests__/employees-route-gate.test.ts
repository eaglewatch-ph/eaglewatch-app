import { describe, it, expect, vi, beforeEach } from 'vitest'

// These two exports read employee PII (birth date, contact number, full home
// address) with the SERVICE-ROLE client, which bypasses RLS entirely. Once the
// employees column grant lands, `authenticated` can no longer read those
// columns at all — so requireAdminExportAccess() stops being one gate among
// several and becomes the ONLY thing between a caller and 11,318 PII rows.
// Which ROLES it admits is asserted separately, in lib/__tests__/export-auth.test.ts.
//
// This is the control that it runs FIRST: not merely that a denied caller gets
// a 403, but that the RLS-bypassing client is never even constructed on the
// denied path.

const { createAdminClient, requireAdminExportAccess } = vi.hoisted(() => ({
  createAdminClient: vi.fn(),
  requireAdminExportAccess: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient, hasAdminClient: () => true }))
vi.mock('@/lib/export-auth', () => ({ requireAdminExportAccess }))

// Mimics the PostgREST read the route pages through fetchAllRows: select().not().order()…order().range(a, b).
function pagedClient(all: unknown[], error: { message: string } | null = null) {
  const q: Record<string, unknown> = {}
  q.select = () => q
  q.not = () => q
  q.order = () => q
  q.range = async (a: number, b: number) =>
    error ? { data: null, error, status: 500 } : { data: all.slice(a, b + 1), error: null, status: 200 }
  return { from: () => q }
}

const emp = (i: number) => ({ guard_code: `G${i}`, full_name: `Guard ${i}`, status: 'active', stores: null, detachments: null })

beforeEach(() => {
  vi.clearAllMocks()
})

describe('GET /api/export/employees', () => {
  it('returns 403 without ever constructing the service-role client', async () => {
    requireAdminExportAccess.mockResolvedValue(new Response('Forbidden', { status: 403 }))

    const { GET } = await import('../employees/route')
    const res = await GET()

    expect(res.status).toBe(403)
    expect(requireAdminExportAccess).toHaveBeenCalledTimes(1)
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('returns 401 without ever constructing the service-role client', async () => {
    requireAdminExportAccess.mockResolvedValue(new Response('Unauthorized', { status: 401 }))

    const { GET } = await import('../employees/route')
    const res = await GET()

    expect(res.status).toBe(401)
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('constructs the service-role client once the gate passes', async () => {
    // Positive control: without this, the test above would still pass if the
    // employees read were deleted outright.
    requireAdminExportAccess.mockResolvedValue(null)
    createAdminClient.mockReturnValue(pagedClient([]))

    const { GET } = await import('../employees/route')
    const res = await GET()

    expect(res.status).toBe(200)
    expect(createAdminClient).toHaveBeenCalledTimes(1)
  })

  // Failure caught: the hosted API caps one request at 1,000 rows, so an unpaged read made the HR export hold only the
  // first ~1,000 of ~11,400 employees with no error shown.
  it('exports every employee when the read spans more than one page', async () => {
    requireAdminExportAccess.mockResolvedValue(null)
    createAdminClient.mockReturnValue(pagedClient(Array.from({ length: 2500 }, (_, i) => emp(i))))

    const { GET } = await import('../employees/route')
    const res = await GET()

    expect(res.status).toBe(200)
    const lines = (await res.text()).trim().split(/\r?\n/)
    expect(lines).toHaveLength(2501) // header + 2,500 rows
  })

  // Failure caught: a failed read used to fall through "data ?? []" into a 200 CSV that looked complete.
  it('returns a failed response, not a 200 CSV, when the read errors', async () => {
    requireAdminExportAccess.mockResolvedValue(null)
    createAdminClient.mockReturnValue(pagedClient([], { message: 'boom' }))

    const { GET } = await import('../employees/route')
    const res = await GET()

    expect(res.status).toBe(500)
    expect(res.headers.get('content-type')).not.toMatch(/csv/)
  })
})
