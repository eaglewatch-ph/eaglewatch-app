import { describe, it, expect, vi, beforeEach } from 'vitest'

// "Select all N matching" must resolve the SAME set the list page shows: status, presets and the
// no_client_emails second pass all go through the page's shared helpers (apply-filters.ts).

const mocks = vi.hoisted(() => ({ from: vi.fn(), serverFrom: vi.fn(), gate: vi.fn(), pins: vi.fn() }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ id: 'admin' })) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: mocks.gate }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { detachment: {} } }))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({ readPinnedDetachmentIds: mocks.pins }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ rpc: vi.fn(), from: mocks.from })) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({ from: mocks.serverFrom })) }))

import { recountDetachmentFilter, recountDetachmentSelection, countDatedTerminated, bulkSetDetachmentMinYears } from '../bulk-actions'

type Site = { id: string; status: string; end_date: string | null; client_id: string | null; client_email_recipients: string[] | null; name?: string; city?: string }

const SITES: Site[] = [
  { id: 'a', status: 'operational', end_date: null, client_id: 'c1', client_email_recipients: [], name: 'SM Glorietta 4', city: 'Makati' },
  { id: 'b', status: 'terminated', end_date: '2026-09-01', client_id: 'c2', client_email_recipients: null, name: 'Greenbelt 3', city: 'Makati' },
  { id: 'c', status: 'terminated', end_date: '2026-09-02', client_id: 'c1', client_email_recipients: ['x@y.ph'], name: 'Ayala Triangle', city: 'Makati' },
  { id: 'd', status: 'single_post', end_date: null, client_id: null, client_email_recipients: [], name: 'Glorietta Annex', city: 'Pasig' },
]

type HealthRow = { detachment_id: string; health?: string; authorized?: number; on_duty?: number }
type ClientRow = { id: string; name?: string; client_email_recipients?: string[] | null; client_group_id?: string | null }

/** A ranged read over fixed rows (or a failing one), thenable so `await from(t).select()` also works. */
function pagedTable(rows: unknown[], error?: { message: string }) {
  const q: Record<string, unknown> = {}
  q.select = () => q
  q.not = () => q
  q.order = () => q
  q.range = async (from: number, to: number) => (error ? { data: null, error } : { data: rows.slice(from, to + 1), error: null })
  q.then = (res: (v: unknown) => unknown) => res(error ? { data: null, error } : { data: rows, error: null })
  return q
}

/** `clients` on the login's client fake: no recipient list in its rows, and a select naming it throws. */
function loginClientsTable(rows: ClientRow[], error?: { message: string }) {
  const q = pagedTable(rows.map((r) => ({ id: r.id, name: r.name, client_group_id: r.client_group_id })), error)
  q.select = (cols: string) => {
    if (cols.includes('client_email_recipients')) throw new Error('unexpected read of client_email_recipients on the login client')
    return q
  }
  return q
}

/**
 * A fake database: `detachments` applies .eq() and the no_client_emails .or() for real (so the QUERY narrows the
 * rows, not just a recorded call); `detachment_coverage_health` and `clients` return fixed rows. The sites and the
 * companies' recipient lists are served by the server's client fake; the login's `detachments` only takes the write.
 */
function fakeDb(opts: {
  health?: HealthRow[]; clients?: ClientRow[]; sites?: Site[]; supervised?: string[]
  healthError?: { message: string }; clientsError?: { message: string }; supervisedError?: { message: string }
} = {}) {
  const calls = { eq: [] as [string, unknown][], order: [] as unknown[][], ranges: [] as [number, number][], update: vi.fn() }
  mocks.from.mockImplementation((table: string) => {
    if (table === 'detachment_coverage_health') return pagedTable(opts.health ?? [], opts.healthError)
    if (table === 'clients') return loginClientsTable(opts.clients ?? [], opts.clientsError)
    if (table === 'detachment_supervisors') return pagedTable((opts.supervised ?? []).map((id) => ({ detachment_id: id })), opts.supervisedError)
    if (table === 'detachments') return { update: calls.update }
    throw new Error(`unexpected table ${table}`)
  })
  mocks.serverFrom.mockImplementation((table: string) => {
    if (table === 'clients') return pagedTable(opts.clients ?? [], opts.clientsError)
    if (table !== 'detachments') throw new Error(`unexpected server read of ${table}`)
    let rows = [...(opts.sites ?? SITES)]
    const b: Record<string, unknown> = {}
    b.select = vi.fn(() => b)
    b.eq = vi.fn((col: string, val: unknown) => {
      calls.eq.push([col, val])
      rows = rows.filter((r) => (r as Record<string, unknown>)[col] === val)
      return b
    })
    b.or = vi.fn((expr: string) => {
      if (expr === 'client_email_recipients.is.null,client_email_recipients.eq.{}') {
        rows = rows.filter((r) => (r.client_email_recipients ?? []).length === 0)
        return b
      }
      // the q-token expression: name.ilike.%t%,city.ilike.%t%[,client_id.in.(id,id)] — applied for real
      const like = [...expr.matchAll(/(name|city)\.ilike\.%([^%]*)%/g)].map((m) => [m[1], m[2].toLowerCase()] as const)
      const clientIds = (expr.match(/client_id\.in\.\(([^)]*)\)/)?.[1] ?? '').split(',').filter(Boolean)
      rows = rows.filter((r) =>
        like.some(([col, t]) => ((r as Record<string, unknown>)[col] as string | undefined ?? '').toLowerCase().includes(t))
        || (!!r.client_id && clientIds.includes(r.client_id)))
      return b
    })
    b.in = vi.fn(() => b)
    b.order = vi.fn((...a: unknown[]) => { calls.order.push(a); return b })
    b.range = vi.fn(async (from: number, to: number) => {
      calls.ranges.push([from, to])
      return { data: rows.slice(from, to + 1), error: null }
    })
    return b
  })
  return calls
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.gate.mockResolvedValue({ ok: true })
  mocks.pins.mockResolvedValue([])
})

describe('resolveDetachmentRows (via recountDetachmentFilter) mirrors the page filter', () => {
  it('no filter resolves every store', async () => {
    fakeDb()
    expect(await recountDetachmentFilter({})).toBe(4)
  })

  it('status narrows the resolved set (the old hand-copy ignored it)', async () => {
    const calls = fakeDb()
    expect(await recountDetachmentFilter({ status: 'terminated' })).toBe(2)
    expect(calls.eq).toContainEqual(['status', 'terminated'])
  })

  it('critically_short keeps only stores whose snapshot health is red', async () => {
    fakeDb({ health: [
      { detachment_id: 'a', health: 'red' },
      { detachment_id: 'b', health: 'green' },
      { detachment_id: 'd', health: 'red' },
    ] })
    expect(await recountDetachmentFilter({ preset: 'critically_short' })).toBe(2)
  })

  it('no_client_emails: own-empty recipients, minus sites that inherit from their client (second pass)', async () => {
    // own-empty: a (c1), b (c2), d (no client). c1 has recipients -> a inherits and drops out.
    fakeDb({ clients: [
      { id: 'c1', client_email_recipients: ['boss@client.ph'] },
      { id: 'c2', client_email_recipients: [] },
    ] })
    expect(await recountDetachmentFilter({ preset: 'no_client_emails' })).toBe(2)
  })

  it('data_gap is a map-only lens: the list page does not filter on it, so neither does bulk', async () => {
    fakeDb()
    expect(await recountDetachmentFilter({ preset: 'data_gap' })).toBe(4)
  })

  it('my_sites with zero pins resolves nothing without reading detachments', async () => {
    mocks.pins.mockResolvedValue([])
    fakeDb()
    expect(await recountDetachmentFilter({ mySites: true })).toBe(0)
    expect(mocks.from).not.toHaveBeenCalled()
    expect(mocks.serverFrom).not.toHaveBeenCalled()
  })

  it('still pages past 1,000 rows with a fresh builder and the unique id tiebreak', async () => {
    const many: Site[] = Array.from({ length: 1005 }, (_, i) => ({ id: `id-${String(i).padStart(4, '0')}`, status: 'terminated', end_date: '2026-09-01', client_id: null, client_email_recipients: [] }))
    const calls = fakeDb({ sites: many })
    expect(await countDatedTerminated({ mode: 'filter', filter: { status: 'terminated' }, excludedIds: [] })).toBe(1005)
    expect(calls.ranges).toEqual([[0, 999], [1000, 1999]])
    expect(calls.order).toContainEqual(['id', { ascending: true }])
    // the status filter was applied to BOTH pages' builders (fresh builder per page)
    expect(calls.eq.filter(([c]) => c === 'status')).toHaveLength(2)
  })
})

describe('recountDetachmentSelection counts the REAL selection (same resolver as the write)', () => {
  it('subtracts only exclusions that still match the filter', async () => {
    fakeDb()
    // status=terminated matches b, c. 'a' (operational) is a stale exclusion: it must NOT be subtracted again.
    expect(await recountDetachmentSelection({ mode: 'filter', filter: { status: 'terminated' }, excludedIds: ['a'] })).toBe(2)
    expect(await recountDetachmentSelection({ mode: 'filter', filter: { status: 'terminated' }, excludedIds: ['b'] })).toBe(1)
    expect(await recountDetachmentSelection({ mode: 'filter', filter: { status: 'terminated' }, excludedIds: ['a', 'b', 'zzz'] })).toBe(1)
    expect(await recountDetachmentSelection({ mode: 'filter', filter: {}, excludedIds: ['a', 'b', 'c', 'd'] })).toBe(0)
  })

  it('ids-mode is the picked ids and reads nothing', async () => {
    fakeDb()
    expect(await recountDetachmentSelection({ mode: 'ids', ids: ['x', 'y', 'z'] })).toBe(3)
    expect(mocks.from).not.toHaveBeenCalled()
    expect(mocks.serverFrom).not.toHaveBeenCalled()
  })

  it('is gated like its sibling: a denied section edit throws before any read', async () => {
    fakeDb()
    mocks.gate.mockResolvedValue({ ok: false, error: 'Not allowed' })
    await expect(recountDetachmentSelection({ mode: 'filter', filter: {}, excludedIds: [] })).rejects.toThrow('Not allowed')
    expect(mocks.from).not.toHaveBeenCalled()
    expect(mocks.serverFrom).not.toHaveBeenCalled()
  })
})

describe('Client Group filter resolves like the list (JS post-filter, never an .in() of ids)', () => {
  const clients = [{ id: 'c1', name: 'Ayala Land', client_group_id: 'g1' }, { id: 'c2', name: 'Zeta Holdings', client_group_id: null }]

  it('a group id keeps only the sites of that group\'s companies', async () => {
    const calls = fakeDb({ clients })
    expect(await recountDetachmentFilter({ clientGroup: 'g1' })).toBe(2) // a, c (client c1)
    expect(calls.eq.find(([col]) => col === 'client_id')).toBeUndefined()
  })
  it("'none' keeps sites whose company has no group or that have no company", async () => {
    fakeDb({ clients })
    expect(await recountDetachmentFilter({ clientGroup: 'none' })).toBe(2) // b (c2), d (no company)
  })
  it('an unknown group id matches nothing', async () => {
    fakeDb({ clients })
    expect(await recountDetachmentFilter({ clientGroup: 'nope' })).toBe(0)
  })
  it('a failed client read rejects (never an unfiltered set)', async () => {
    fakeDb({ clientsError: { message: 'clients down' } })
    await expect(recountDetachmentFilter({ clientGroup: 'g1' })).rejects.toThrow(/client list/i)
  })
})

describe('q / no_supervisor / understaffed resolve through the shared helpers', () => {
  it('q matches site names (case-insensitive) — only matching stores are counted', async () => {
    fakeDb({ clients: [{ id: 'c1', name: 'Ayala Land' }] })
    // 'glorietta' is in the names of a and d; c1's name does not contain it.
    expect(await recountDetachmentFilter({ q: 'glorietta' })).toBe(2)
  })

  it('q also matches client names (the client-name branch of the token OR)', async () => {
    fakeDb({ clients: [{ id: 'c2', name: 'Zeta Holdings' }] })
    // no site name/city contains "zeta"; b belongs to client c2.
    expect(await recountDetachmentFilter({ q: 'zeta' })).toBe(1)
  })

  it('q matches city', async () => {
    fakeDb({ clients: [] })
    expect(await recountDetachmentFilter({ q: 'pasig' })).toBe(1)
  })

  it('no_supervisor excludes stores that already have a supervisor', async () => {
    fakeDb({ supervised: ['a', 'c'] })
    expect(await recountDetachmentFilter({ preset: 'no_supervisor' })).toBe(2) // b, d
  })

  it('understaffed keeps only authorized > 0 && on_duty < authorized', async () => {
    fakeDb({ health: [
      { detachment_id: 'a', authorized: 5, on_duty: 3 },  // short
      { detachment_id: 'b', authorized: 2, on_duty: 2 },  // covered
      { detachment_id: 'c', authorized: 0, on_duty: 0 },  // no IDOF
      { detachment_id: 'd', authorized: 3, on_duty: 0 },  // short
    ] })
    expect(await recountDetachmentFilter({ preset: 'understaffed' })).toBe(2)
    expect(await recountDetachmentSelection({ mode: 'filter', filter: { preset: 'understaffed' }, excludedIds: ['a'] })).toBe(1)
  })
})

describe('a failed preset read fails closed — never an empty or partial selection', () => {
  it('bulkSetDetachmentMinYears returns the readable selection error and writes nothing', async () => {
    const calls = fakeDb({ healthError: { message: 'connection reset' } })
    const res = await bulkSetDetachmentMinYears(null, { mode: 'filter', filter: { preset: 'understaffed' }, excludedIds: [] })
    expect(res).toEqual({ ok: false, error: 'Could not read the selection. Try again.' })
    expect(calls.update).not.toHaveBeenCalled()
  })

  it('same for critically_short and no_client_emails', async () => {
    const calls = fakeDb({ healthError: { message: 'x' }, clientsError: { message: 'y' } })
    for (const preset of ['critically_short', 'no_client_emails'] as const) {
      const res = await bulkSetDetachmentMinYears(3, { mode: 'filter', filter: { preset }, excludedIds: [] })
      expect(res).toEqual({ ok: false, error: 'Could not read the selection. Try again.' })
    }
    expect(calls.update).not.toHaveBeenCalled()
  })

  it('the recount rejects (the confirm dialog then blocks Confirm) instead of reporting 0', async () => {
    fakeDb({ healthError: { message: 'connection reset' } })
    await expect(recountDetachmentFilter({ preset: 'understaffed' })).rejects.toThrow(/coverage|health|read/i)
  })

  it('a failed clients read while expanding a q token fails closed (never silently drops the client-name branch)', async () => {
    const calls = fakeDb({ clientsError: { message: 'clients down' } })
    const res = await bulkSetDetachmentMinYears(3, { mode: 'filter', filter: { q: 'zeta' }, excludedIds: [] })
    expect(res).toEqual({ ok: false, error: 'Could not read the selection. Try again.' })
    expect(calls.update).not.toHaveBeenCalled()
    await expect(recountDetachmentFilter({ q: 'zeta' })).rejects.toThrow(/client|read/i)
  })

  it('a failed pinned-sites read (my_sites) fails closed with the readable message and no write', async () => {
    mocks.pins.mockRejectedValue(new Error('Could not read your pinned sites: connection reset'))
    const calls = fakeDb()
    const res = await bulkSetDetachmentMinYears(3, { mode: 'filter', filter: { mySites: true }, excludedIds: [] })
    expect(res).toEqual({ ok: false, error: 'Could not read the selection. Try again.' })
    expect(calls.update).not.toHaveBeenCalled()
    await expect(recountDetachmentFilter({ mySites: true })).rejects.toThrow(/pinned sites/)
  })

  it('a failed no_supervisor read fails closed with the readable message and no write', async () => {
    const calls = fakeDb({ supervisedError: { message: 'connection reset' } })
    const res = await bulkSetDetachmentMinYears(null, { mode: 'filter', filter: { preset: 'no_supervisor' }, excludedIds: [] })
    expect(res).toEqual({ ok: false, error: 'Could not read the selection. Try again.' })
    expect(calls.update).not.toHaveBeenCalled()
    await expect(recountDetachmentFilter({ preset: 'no_supervisor' })).rejects.toThrow(/^Could not read the supervisor assignments/)
  })
})
