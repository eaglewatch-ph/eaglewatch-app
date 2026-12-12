import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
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
    if (resolvedFilters.pastGate) return resolvedFilters.client()
    throw new Error('stop: past the gate')
  },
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

// ---- Resolved export: ?q= and ?outcome= narrow the cases BEFORE the 5,000-row cut ----
// The Resolved CSV export reads the newest 5,000 closed cases. With more than 5,000 closed cases, a search for a guard whose case is older than the cut
// used to return a file without it (the filters ran after the cut), and a fix must keep matching the on-screen page. Below, fetchKeysetRows /
// selectAllInChunks / loadEmployeePii are replaced by an in-memory stand-in over a synthetic table, ONLY while `pastGate` is set (the gate tests above keep
// the real modules), so the test sees which read the route asks for and what filters the query carries, without a database.
type Case = {
  id: string
  employee_id: string
  closed_at: string
  outcome: string
  employees: { full_name: string; guard_code: string }
  detachments: { name: string }
}

const resolvedFilters = vi.hoisted(() => ({
  pastGate: false,
  // The session client the route gets once past the gate (set below).
  client: (() => {
    throw new Error('resolvedFilters.client not set')
  }) as () => unknown,
  table: [] as unknown[],
  // One entry per query the route builds: the select string and the filters chained on it.
  queries: [] as { select: string; eq: [string, unknown][]; in: [string, string[]][] }[],
  // When set, the search index read reports it was cut at its ceiling.
  ceilingHit: false,
}))

function builder(select: string) {
  const rec = { select, eq: [] as [string, unknown][], in: [] as [string, string[]][] }
  resolvedFilters.queries.push(rec)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b: any = {
    not: () => b,
    eq: (c: string, v: unknown) => (rec.eq.push([c, v]), b),
    in: (c: string, v: string[]) => (rec.in.push([c, v]), b),
  }
  return { b, rec }
}

resolvedFilters.client = () => ({ from: () => ({ select: (select: string) => builder(select).b }) })

// The rows a built query would return, honouring the filters recorded on it.
function resolve(rec: { eq: [string, unknown][]; in: [string, string[]][] }): Case[] {
  let rows = (resolvedFilters.table as Case[])
  for (const [c, v] of rec.eq) rows = rows.filter((r) => (r as Record<string, unknown>)[c] === v)
  for (const [, ids] of rec.in) rows = rows.filter((r) => ids.includes(r.id))
  return rows
}

vi.mock('@/lib/employees/pii-lookup', async (importActual) => {
  const actual = await importActual<Record<string, unknown>>()
  return { ...actual, loadEmployeePii: (...a: unknown[]) => (resolvedFilters.pastGate ? new Map() : (actual.loadEmployeePii as (...x: unknown[]) => unknown)(...a)) }
})
vi.mock('@/lib/dashboard/fetch-keyset-rows', async (importActual) => {
  const actual = await importActual<Record<string, unknown>>()
  return {
    ...actual,
    fetchKeysetRows: async (build: () => unknown, opts: { maxRows: number }) => {
      if (!resolvedFilters.pastGate) return (actual.fetchKeysetRows as (...x: unknown[]) => unknown)(build, opts)
      const before = resolvedFilters.queries.length
      build()
      const rows = resolve(resolvedFilters.queries[before])
      // Same contract as the real helper: at most maxRows rows, truncated when a probe row past the cap existed.
      const ceiling = resolvedFilters.queries[before].select.startsWith('id, closed_at') && resolvedFilters.ceilingHit
      return { rows: rows.slice(0, opts.maxRows), truncated: ceiling || rows.length > opts.maxRows }
    },
  }
})
vi.mock('@/lib/supabase/chunked-in', async (importActual) => {
  const actual = await importActual<Record<string, unknown>>()
  return {
    ...actual,
    selectAllInChunks: async (ids: string[], build: (chunk: string[]) => unknown) => {
      if (!resolvedFilters.pastGate) return (actual.selectAllInChunks as (...x: unknown[]) => unknown)(ids, build)
      const out: Case[] = []
      // Chunks of 50, answered in reverse order: the route must restore newest-first itself.
      for (let i = 0; i < ids.length; i += 50) {
        const before = resolvedFilters.queries.length
        build(ids.slice(i, i + 50))
        out.unshift(...resolve(resolvedFilters.queries[before]))
      }
      return out
    },
  }
})

const callResolved = (qs: string) => resolved(new NextRequest(`http://localhost/export${qs}`))

// 5,100 synthetic closed cases, newest first. Guard "G-00000" is the newest, "G-05099" the oldest: past the 5,000-row cut.
function seed(n: number, outcomeOf: (i: number) => string = () => 'returned') {
  resolvedFilters.table = Array.from({ length: n }, (_, i) => ({
    id: `case-${String(i).padStart(5, '0')}`,
    employee_id: `emp-${i}`,
    closed_at: new Date(Date.UTC(2026, 0, 1) - i * 60_000).toISOString(),
    outcome: outcomeOf(i),
    employees: { full_name: `Guard Number ${i}`, guard_code: `G-${String(i).padStart(5, '0')}` },
    detachments: { name: i === 5099 ? 'Sampaguita Outpost' : 'Main Post' },
  }))
}

const dataLines = (csv: string) => csv.split('\r\n').filter((l) => l && !l.startsWith('#')).slice(1)

describe('resolved export: search and outcome narrow the cases before the 5,000-row cut', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resolvedFilters.pastGate = true
    resolvedFilters.queries = []
    resolvedFilters.ceilingHit = false
    h.getAdminAccess.mockResolvedValue({ isAdmin: true })
    h.canViewSection.mockReturnValue(true)
    seed(5100)
  })

  afterEach(() => {
    resolvedFilters.pastGate = false
  })

  it('a q matching a case older than the cut is in the file, with no truncation notice', async () => {
    const res = await callResolved('?q=g-05099')
    expect(res.status).toBe(200)
    const csv = await res.text()
    expect(csv).toContain('G-05099')
    expect(csv).not.toContain('# Export limited')
    expect(dataLines(csv)).toHaveLength(1)
  })

  it('q also matches the detachment name, and a search over 5,000 matches keeps the newest 5,000 with the notice', async () => {
    expect(await (await callResolved('?q=sampaguita')).text()).toContain('G-05099')
    const csv = await (await callResolved('?q=guard number')).text()
    expect(csv).toContain('# Export limited to first 5000 rows')
    expect(csv).toContain('G-00000')
    expect(csv).not.toContain('G-05000')
    const lines = dataLines(csv)
    expect(lines).toHaveLength(5000)
    // Newest-first order survives the out-of-order chunked read.
    expect(lines[0]).toContain('G-00000')
    expect(lines[4999]).toContain('G-04999')
  })

  it('outcome is applied to the database read (.eq), not to the rows after the cut', async () => {
    seed(5100, (i) => (i === 5099 ? 'permanent' : 'returned'))
    const csv = await (await callResolved('?outcome=Permanent')).text()
    expect(resolvedFilters.queries[0].eq).toContainEqual(['outcome', 'permanent'])
    expect(csv).toContain('G-05099')
    expect(csv).not.toContain('# Export limited')
  })

  it('q and outcome together: the search index read carries the outcome filter, so an older case matching both is not cut', async () => {
    // 5,099 newer cases match q but have the wrong outcome; only the oldest is 'permanent'. An index read without the outcome filter would cut at 5,000 and drop it.
    seed(5100, (i) => (i === 5099 ? 'permanent' : 'returned'))
    const csv = await (await callResolved('?q=guard&outcome=permanent')).text()
    expect(resolvedFilters.queries[0].select).toMatch(/^id, closed_at/)
    expect(resolvedFilters.queries[0].eq).toContainEqual(['outcome', 'permanent'])
    expect(dataLines(csv)).toHaveLength(1)
    expect(csv).toContain('G-05099')
    expect(csv).not.toContain('# Export limited')
  })

  it('an unsearched export over the limit keeps 5,000 rows and the notice', async () => {
    const csv = await (await callResolved('')).text()
    expect(csv).toContain('# Export limited to first 5000 rows')
    expect(dataLines(csv)).toHaveLength(5000)
    expect(csv).not.toContain('G-05000')
    expect(resolvedFilters.queries).toHaveLength(1) // one read, no search index
  })

  it('a search that hits the read ceiling answers 500, never a short file', async () => {
    resolvedFilters.ceilingHit = true
    const res = await callResolved('?q=guard')
    expect(res.status).toBe(500)
    expect(await res.text()).toMatch(/^Export failed: /)
  })
})
