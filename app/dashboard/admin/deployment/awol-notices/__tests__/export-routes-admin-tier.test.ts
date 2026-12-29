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
  // the search-before-limit tests below get past the gate: a session client that does not throw, and the open cases the read returns
  pastGate: false,
  rows: [] as Record<string, unknown>[],
  // the batch export test's own session client
  session: null as unknown,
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
    if (h.session) return h.session
    if (h.pastGate) return {}
    if (resolvedFilters.pastGate) return resolvedFilters.client()
    throw new Error('stop: past the gate')
  },
}))
vi.mock('@/lib/awol/repeat-awol', async (orig) => ({
  ...(await orig<typeof import('@/lib/awol/repeat-awol')>()),
  loadPriorAwolCounts: async () => new Map(),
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
  h.session = null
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
  // Synthetic address fields by employee id; the stand-in address read answers only the ids it is asked for (empty = no guard has an address).
  pii: new Map<string, Record<string, string>>(),
  // Every employee id the route asked the address read for, one array per call (reset per test that checks it).
  piiAsks: [] as string[][],
}))

function builder(select: string) {
  const rec = { select, eq: [] as [string, unknown][], in: [] as [string, string[]][] }
  resolvedFilters.queries.push(rec)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b: any = {
    not: () => b,
    is: () => b,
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
  return {
    ...actual,
    loadEmployeePii: (...a: unknown[]) => {
      // The active-export search tests (h.pastGate) need no contact details.
      if (h.pastGate || h.session) return new Map()
      if (!resolvedFilters.pastGate) return (actual.loadEmployeePii as (...x: unknown[]) => unknown)(...a)
      const ids = a[0] as (string | null)[]
      resolvedFilters.piiAsks.push(ids.filter((id): id is string => !!id))
      return new Map(ids.filter((id): id is string => !!id && resolvedFilters.pii.has(id)).map((id) => [id, resolvedFilters.pii.get(id)!]))
    },
  }
})
vi.mock('@/lib/dashboard/fetch-keyset-rows', async (importActual) => {
  const actual = await importActual<Record<string, unknown>>()
  return {
    ...actual,
    fetchKeysetRows: async (build: () => unknown, opts: { maxRows: number }) => {
      // The active-export search tests (h.pastGate) read the open cases from h.rows.
      if (h.pastGate) return { rows: h.rows, truncated: false }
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

// ---- Addresses export: the 5,000-row cap counts exported rows, not open cases ----
// The cap used to cut the open CASES (earliest last duty date first) before the guard dedup, the tier / Bounced filter and the name search ran, so it counted
// cases, not exported rows: a lone bounced guard whose case was the 5,001st by last duty date was dropped from the Bounced export, with an "Export limited"
// notice on a file that had nothing else to hold. Same in-memory stand-ins as above; the address read returns no addresses unless a test sets `pii`.
const callAddresses = (qs: string) => addresses(new NextRequest(`http://localhost/export${qs}`))

// n open cases, one per guard; case i has last duty date i days after 2026-01-01 (case 0 is the earliest). Only those in `bounced` have a returned letter.
function seedOpenCases(n: number, bounced: number[] = []) {
  resolvedFilters.table = Array.from({ length: n }, (_, i) => ({
    id: `case-${String(i).padStart(5, '0')}`,
    employee_id: `emp-${i}`,
    confirmed_at: null,
    current_notice_sequence: 1,
    last_duty_date: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
    employees: { full_name: `Guard Number ${i}`, guard_code: `G-${String(i).padStart(5, '0')}` },
    detachments: { name: 'Main Post' },
    awol_notices: [
      bounced.includes(i)
        ? { id: `n-${i}`, sequence: 1, date_sent: '2026-02-01', delivery_status: 'returned', returned_at: '2026-02-10', returned_reason: null, returned_resolution: null }
        : { id: `n-${i}`, sequence: 1, date_sent: '2026-02-01', delivery_status: 'delivered', returned_at: null, returned_reason: null, returned_resolution: null },
    ],
  }))
}

describe('addresses export: the 5,000-row cap counts exported rows, not open cases', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resolvedFilters.pastGate = true
    resolvedFilters.queries = []
    resolvedFilters.ceilingHit = false
    resolvedFilters.pii = new Map()
    resolvedFilters.piiAsks = []
    h.getAdminAccess.mockResolvedValue({ isAdmin: true })
    h.canViewSection.mockReturnValue(true)
  })

  afterEach(() => {
    resolvedFilters.pastGate = false
  })

  // Failure caught: the export reads the home addresses (a service-role read) of guards it then discards, because the Bounced and name filters need no address.
  it('tier=bounced asks the address read only for the bounced guard, never for the other open cases (issue #90)', async () => {
    seedOpenCases(2500, [1500])
    const csv = await (await callAddresses('?tier=bounced')).text()
    const lines = dataLines(csv)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('G-01500')
    expect(resolvedFilters.piiAsks.flat()).toEqual(['emp-1500'])
  })

  it('a q search asks the address read only for the guard it matches (issue #90)', async () => {
    seedOpenCases(2500)
    const csv = await (await callAddresses('?q=g-01500')).text()
    const lines = dataLines(csv)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('G-01500')
    expect(resolvedFilters.piiAsks.flat()).toEqual(['emp-1500'])
  })

  it('a complete-address guard whose case is past the first lookup block and past the 5,000th is exported under tier=complete, with no notice', async () => {
    seedOpenCases(5001)
    resolvedFilters.pii.set('emp-5000', { address_street: '1 Test St', address_barangay: 'Brgy Test', address_city: 'Testville', address_postal_code: '1000' })
    const csv = await (await callAddresses('?tier=complete')).text()
    expect(csv).not.toContain('# Export limited')
    const lines = dataLines(csv)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('G-05000')
    expect(lines[0]).toContain('1 Test St')
  })

  it('a lone bounced guard whose case is past the 5,000th by last duty date is exported, with no truncation notice', async () => {
    seedOpenCases(5001, [5000])
    const csv = await (await callAddresses('?tier=bounced')).text()
    expect(csv).not.toContain('# Export limited')
    const lines = dataLines(csv)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('G-05000')
  })

  it('a q search matching only a guard past the 5,000th case is exported, with no notice', async () => {
    seedOpenCases(5001)
    const csv = await (await callAddresses('?q=g-05000')).text()
    expect(csv).not.toContain('# Export limited')
    expect(dataLines(csv)).toHaveLength(1)
  })

  it('more than 5,000 matching guards keeps the first 5,000 in last-duty-date order and says so', async () => {
    seedOpenCases(5002)
    const csv = await (await callAddresses('')).text()
    expect(csv).toContain('# Export limited to first 5000 rows')
    const lines = dataLines(csv)
    expect(lines).toHaveLength(5000)
    expect(lines[0]).toContain('G-00000')
    expect(lines[4999]).toContain('G-04999')
    expect(csv).not.toContain('G-05000')
  })

  it('exactly 5,000 matching guards is a complete file: no notice', async () => {
    seedOpenCases(5000)
    const csv = await (await callAddresses('')).text()
    expect(csv).not.toContain('# Export limited')
    expect(dataLines(csv)).toHaveLength(5000)
  })

  it('a guard with two open cases is one row, so the duplicate does not use up the cap', async () => {
    seedOpenCases(5000)
    resolvedFilters.table.splice(1, 0, { ...(resolvedFilters.table[0] as object), id: 'case-dup' })
    const csv = await (await callAddresses('')).text()
    expect(csv).not.toContain('# Export limited')
    expect(dataLines(csv)).toHaveLength(5000)
  })
})

// Under tier=all and tier=bounced the address does not decide whether a guard is exported (only the notices and the name do), so a guard past the cap needs
// no address read: the lookup used to cover the whole walk block (1,000 guards) before the cap check threw the surplus away, reading up to ~1,000 private
// addresses for nothing. The extra matching guard still has to be seen, because it is what marks the file truncated.
describe('addresses export: the address read stops at the cap', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resolvedFilters.pastGate = true
    resolvedFilters.queries = []
    resolvedFilters.ceilingHit = false
    resolvedFilters.pii = new Map()
    resolvedFilters.piiAsks = []
    h.getAdminAccess.mockResolvedValue({ isAdmin: true })
    h.canViewSection.mockReturnValue(true)
  })

  afterEach(() => {
    resolvedFilters.pastGate = false
  })

  it('tier=all with 6,000 matching guards reads addresses for the first 5,000 only, and the file still says it is truncated', async () => {
    seedOpenCases(6000)
    const csv = await (await callAddresses('?tier=all')).text()
    const asked = resolvedFilters.piiAsks.flat()
    expect(asked).toEqual(Array.from({ length: 5000 }, (_, i) => `emp-${i}`))
    expect(csv).toContain('# Export limited to first 5000 rows')
    expect(dataLines(csv)).toHaveLength(5000)
  })

  it('tier=bounced counts only bounced guards against the cap: addresses are read for the first 5,000 bounced guards, none for the others', async () => {
    const bounced = Array.from({ length: 6000 }, (_, i) => i).filter((i) => i % 10 !== 0)
    seedOpenCases(6600, bounced)
    const csv = await (await callAddresses('?tier=bounced')).text()
    const asked = resolvedFilters.piiAsks.flat()
    expect(asked).toEqual(bounced.slice(0, 5000).map((i) => `emp-${i}`))
    expect(csv).toContain('# Export limited to first 5000 rows')
    expect(dataLines(csv)).toHaveLength(5000)
  })
})

describe('batch export — the mailing list of an approved batch', () => {
  // A session client over the letters and re-mails of one batch, one of each never recorded; only the `not … is null` filter is honoured.
  const tables: Record<string, Record<string, unknown>[]> = {
    awol_notices: [
      { id: 'n1', sequence: 1, approved_at: '2026-11-02', address_snapshot: 'Recorded Street' },
      { id: 'n2', sequence: 1, approved_at: null, address_snapshot: 'Unrecorded Street' },
    ],
    awol_notice_remails: [
      { id: 'r1', remailed_at: '2026-11-02', address_snapshot: 'Mailed Avenue' },
      { id: 'r2', remailed_at: null, address_snapshot: 'Waiting Avenue' },
    ],
  }

  const csv = async (status: string) => {
    h.session = {
      from: (table: string) => {
        let rows = tables[table] ?? []
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const q: any = {
          select: () => q, eq: () => q, order: () => q, limit: () => q,
          not: (col: string) => ((rows = rows.filter((r) => r[col] != null)), q),
          maybeSingle: async () => ({ data: { status }, error: null }),
          then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(ok),
        }
        return q
      },
    }
    return (await call(batch)).text()
  }

  // The failure caught: a letter whose detach failed is on the approved batch's mailing list and is mailed with no record of it.
  it('lists only recorded letters and mailed re-mails', async () => {
    const file = await csv('approved')
    expect(file).toContain('Recorded Street')
    expect(file).toContain('Mailed Avenue')
    expect(file).not.toContain('Unrecorded Street')
    expect(file).not.toContain('Waiting Avenue')
  })

  // The failure caught: nothing in a draft is stamped yet, so the same filters download a header-only file.
  it('lists every attached letter and re-mail while the batch is a draft', async () => {
    const file = await csv('draft')
    expect(file).toContain('Recorded Street')
    expect(file).toContain('Unrecorded Street')
    expect(file).toContain('Mailed Avenue')
    expect(file).toContain('Waiting Avenue')
  })
})
