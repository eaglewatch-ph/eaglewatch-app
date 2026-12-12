import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// The AWOL CSV exports sit under /dashboard/admin but a route handler skips the segment layout. canViewSection also
// admits a profile with admin_classifications but no admin role, while loadEmployeePii reads closed employees columns
// (contact number, home address) with the service-role client — so each export needs the admin tier too, and must
// answer 403 before any client is constructed.
const h = vi.hoisted(() => ({
  createAdmin: vi.fn(),
  createSession: vi.fn(),
  getAdminAccess: vi.fn(),
  canViewSection: vi.fn(),
  view: true,
  // the search-before-limit tests below get past the gate: a session client that does not throw, and the open cases the read returns
  pastGate: false,
  rows: [] as Record<string, unknown>[],
}))

vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: h.getAdminAccess, canViewSection: h.canViewSection }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => {
    h.createAdmin()
    throw new Error('stop: past the gate')
  },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    h.createSession()
    if (h.pastGate) return {}
    throw new Error('stop: past the gate')
  },
}))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))
vi.mock('@/lib/awol/repeat-awol', async (orig) => ({
  ...(await orig<typeof import('@/lib/awol/repeat-awol')>()),
  loadPriorAwolCounts: async () => new Map(),
}))
vi.mock('@/lib/dashboard/fetch-keyset-rows', async (orig) => ({
  ...(await orig<typeof import('@/lib/dashboard/fetch-keyset-rows')>()),
  fetchKeysetRows: async () => ({ rows: h.rows, truncated: false }),
}))

import { GET as review } from '../export/route'
import { GET as active } from '../active/export/route'
import { GET as resolved } from '../resolved/export/route'
import { GET as batch } from '../batch/export/route'
import { GET as addresses } from '../addresses/export/route'

const ROUTES = { review, active, resolved, batch, addresses } as const
const call = (GET: (r: NextRequest) => Promise<Response>) => GET(new NextRequest('http://localhost/export?batchId=b1'))

beforeEach(() => {
  vi.clearAllMocks()
  h.getAdminAccess.mockResolvedValue({ isAdmin: true })
  h.view = true
  h.pastGate = false
  h.rows = []
  h.canViewSection.mockImplementation((a: unknown) => a !== null && h.view)
})

describe.each(Object.entries(ROUTES))('%s export route', (_name, GET) => {
  it('returns 403 for a non-admin who holds deployment via classifications, before any client is constructed', async () => {
    h.getAdminAccess.mockResolvedValue({ isAdmin: false })
    const res = await call(GET as (r: NextRequest) => Promise<Response>)
    expect(res.status).toBe(403)
    expect(h.createAdmin).not.toHaveBeenCalled()
    expect(h.createSession).not.toHaveBeenCalled()
  })

  it('returns 403 when signed out or when the section is not viewable', async () => {
    h.getAdminAccess.mockResolvedValue(null)
    expect((await call(GET as (r: NextRequest) => Promise<Response>)).status).toBe(403)
    h.getAdminAccess.mockResolvedValue({ isAdmin: true })
    h.view = false
    expect((await call(GET as (r: NextRequest) => Promise<Response>)).status).toBe(403)
    expect(h.createSession).not.toHaveBeenCalled()
  })

  it('CONTROL — an admin with deployment view gets past the gate', async () => {
    await expect(call(GET as (r: NextRequest) => Promise<Response>)).rejects.toThrow('stop: past the gate')
    expect(h.canViewSection).toHaveBeenCalledWith({ isAdmin: true }, 'deployment')
  })
})

describe('active export — the search narrows the cases before the 5,000-row limit', () => {
  const MAX_ROWS = 5000
  const kase = (i: number, name: string, code: string, detachment = 'Alpha Post') => ({
    id: `case-${String(i).padStart(6, '0')}`,
    employee_id: `emp-${i}`,
    last_duty_date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`,
    employees: { full_name: name, guard_code: code },
    detachments: { name: detachment },
    awol_notices: [],
  })
  const search = async (q?: string) => {
    h.pastGate = true
    const url = new URL('http://localhost/export')
    if (q) url.searchParams.set('q', q)
    const res = await active(new NextRequest(url))
    return res.text()
  }

  // The failure caught: with more than 5,000 open cases the search was applied after the cut, so a guard past the cut returned an empty file
  // plus a "limited to first 5000 rows" notice.
  it('a search matching a case past the 5,000-row cut returns that case with no truncation notice', async () => {
    // a null last duty date sorts after every dated case
    h.rows = Array.from({ length: MAX_ROWS + 1 }, (_, i) => kase(i, `Guard ${i}`, `G${i}`))
    h.rows.push({ ...kase(MAX_ROWS + 1, 'Zed Lastcase', 'ZZ-001', 'Beta Post'), last_duty_date: null })
    const text = await search('zed lastcase')
    expect(text).toContain('Zed Lastcase')
    expect(text).not.toContain('Export limited')
    expect(text).not.toContain('Guard 0,')
  })

  // The failure caught: a search by guard code or detachment name stopped matching, or became case-sensitive, after the filter moved.
  it('matches guard code and detachment name case-insensitively', async () => {
    h.rows = [kase(1, 'One', 'AB-100'), kase(2, 'Two', 'CD-200', 'Gamma Post')]
    const byCode = await search('ab-100')
    expect(byCode).toContain('One')
    expect(byCode).not.toContain('Two')
    const byDetachment = await search('GAMMA')
    expect(byDetachment).toContain('Two')
    expect(byDetachment).not.toContain('One')
  })

  // The failure caught: the truncation notice is dropped when it applies (an unsearched export over the limit).
  it('an unsearched export over the limit keeps the first 5,000 rows and the notice', async () => {
    h.rows = Array.from({ length: MAX_ROWS + 3 }, (_, i) => kase(i, `Guard ${i}`, `G${i}`))
    const text = await search()
    expect(text).toContain(`Export limited to first ${MAX_ROWS} rows`)
    expect(text.trim().split('\n').length).toBe(1 + 1 + MAX_ROWS)
  })
})
