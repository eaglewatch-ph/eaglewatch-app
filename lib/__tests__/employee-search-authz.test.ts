import { describe, it, expect, vi, beforeEach } from 'vitest'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'

// searchEmployees authorization: SA/admin unscoped, a supervisor scoped to their own detachments
// (exactly the slice the offline picker cache already holds), a plain guard and an anonymous caller refused.
// Roles are simulated at the lib/auth gate level: requireSaOrAdmin / requireSupervisorOrAdmin throw the
// same Forbidden errors the real ones do, and an anonymous caller is redirected to /login.

type Call = { table: string; method: string; args: unknown[] }
const h = vi.hoisted(() => ({
  calls: [] as { table: string; method: string; args: unknown[] }[],
  rows: [] as Record<string, unknown>[],
  // opt-in: honour the recorded .in() filters over h.rows, so allow/deny is decided by the query and not by the fixture
  filterRows: false,
  lastDets: vi.fn(),
  admin: { client: 'service-role' },
  saOrAdmin: vi.fn(),
  supervisorOrAdmin: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({
  requireSaOrAdmin: h.saOrAdmin,
  requireSupervisorOrAdmin: h.supervisorOrAdmin,
}))
vi.mock('@/lib/episodes/effective-detachment', () => ({ getLastClosedDetachments: h.lastDets }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      const inFilters: [string, unknown[]][] = []
      for (const m of ['select', 'eq', 'in', 'not', 'ilike', 'contains', 'order', 'limit']) {
        b[m] = (...args: unknown[]) => {
          h.calls.push({ table, method: m, args })
          if (m === 'in') inFilters.push([args[0] as string, args[1] as unknown[]])
          return b
        }
      }
      b.maybeSingle = async () => ({ data: h.rows[0] ?? null })
      b.then = (resolve: (v: unknown) => void) =>
        resolve({ data: h.filterRows ? h.rows.filter((r) => inFilters.every(([col, list]) => list.includes(r[col]))) : h.rows })
      return b
    },
  })),
}))

import { getEmployeeById, searchEmployees } from '../employee-search'

const DET_A = '11111111-1111-4111-8111-111111111111'
const DET_B = '22222222-2222-4222-8222-222222222222'
const DET_OTHER = '99999999-9999-4999-8999-999999999999'

const forbidden = (m: string) => () => { throw new Error(m) }
function asAnonymous() {
  const redirect = () => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }) }
  h.saOrAdmin.mockImplementation(redirect)
  h.supervisorOrAdmin.mockImplementation(redirect)
}
function asGuard() {
  h.saOrAdmin.mockImplementation(forbidden('Forbidden: SA or admin role required'))
  h.supervisorOrAdmin.mockImplementation(forbidden('Forbidden: supervisor or admin role required'))
}
function asSupervisor(detachmentIds: string[]) {
  h.saOrAdmin.mockImplementation(forbidden('Forbidden: SA or admin role required'))
  h.supervisorOrAdmin.mockResolvedValue({ isAdmin: false, isSupervisor: true, detachmentIds })
}
function asSaOrAdmin() {
  h.saOrAdmin.mockResolvedValue({ isAdmin: true })
  h.supervisorOrAdmin.mockImplementation(forbidden('Forbidden: supervisor or admin role required'))
}

const empCalls = () => h.calls.filter((c): c is Call => c.table === 'employees')
const filtered = (method: string, ...args: unknown[]) =>
  empCalls().some((c) => c.method === method && JSON.stringify(c.args) === JSON.stringify(args))

beforeEach(() => {
  h.calls.length = 0
  h.filterRows = false
  h.lastDets.mockReset()
  h.lastDets.mockResolvedValue(new Map())
  h.rows = [{ id: 'e1', full_name: 'Test Guard One', position: 'SG', guard_code: '1001', status: 'active', photo_url: null, detachment_id: DET_A, detachments: { name: 'Det A' } }]
  h.saOrAdmin.mockReset()
  h.supervisorOrAdmin.mockReset()
})

describe('searchEmployees authorization', () => {
  it('lets a supervisor search, scoped to their own detachments', async () => {
    asSupervisor([DET_A, DET_B])
    const res = await searchEmployees('test guard')
    expect(res.map((r) => r.id)).toEqual(['e1'])
    expect(filtered('in', 'detachment_id', [DET_A, DET_B])).toBe(true)
    // every query a name-like search fires (name and current-code paths) carries the scope;
    // the previous-code path only runs for code-like input and is covered by the next test
    const selects = empCalls().filter((c) => c.method === 'select').length
    expect(empCalls().filter((c) => c.method === 'in' && c.args[0] === 'detachment_id')).toHaveLength(selects)
  })

  it('a code-like search also fires the previous-code query, and every query carries the supervisor scope', async () => {
    asSupervisor([DET_A, DET_B])
    await searchEmployees('1001')
    expect(filtered('contains', 'previous_guard_codes', ['1001'])).toBe(true)
    // name + current-code + previous-code = three selects, each scoped to the supervisor's detachments
    const selects = empCalls().filter((c) => c.method === 'select').length
    expect(selects).toBe(3)
    const scoped = empCalls().filter((c) => c.method === 'in' && c.args[0] === 'detachment_id')
    expect(scoped).toHaveLength(selects)
    for (const c of scoped) expect(c.args[1]).toEqual([DET_A, DET_B])
  })

  it('a supervisor asking for a detachment outside their own gets nothing and no query runs', async () => {
    asSupervisor([DET_A])
    expect(await searchEmployees('test guard', { detachmentId: DET_OTHER })).toEqual([])
    expect(empCalls()).toHaveLength(0)
  })

  it('a supervisor asking for one of their own detachments is narrowed to that one', async () => {
    asSupervisor([DET_A, DET_B])
    await searchEmployees('test guard', { detachmentId: DET_B })
    expect(filtered('in', 'detachment_id', [DET_B])).toBe(true)
    expect(filtered('in', 'detachment_id', [DET_A, DET_B])).toBe(false)
  })

  it('a supervisor with no assigned detachments gets nothing and no query runs', async () => {
    asSupervisor([])
    expect(await searchEmployees('test guard')).toEqual([])
    expect(empCalls()).toHaveLength(0)
  })

  it('a supervisor never gets the full roster: a long detachment list is chunked, not truncated', async () => {
    const many = Array.from({ length: 120 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    asSupervisor(many)
    await searchEmployees('test guard')
    const lists = empCalls().filter((c) => c.method === 'in' && c.args[0] === 'detachment_id').map((c) => c.args[1] as string[])
    expect(lists.every((l) => l.length <= 50)).toBe(true)
    expect(new Set(lists.flat())).toEqual(new Set(many))
  })

  it('SA/admin stay unscoped', async () => {
    asSaOrAdmin()
    const res = await searchEmployees('test guard')
    expect(res).toHaveLength(1)
    expect(empCalls().some((c) => c.method === 'in' && c.args[0] === 'detachment_id')).toBe(false)
    expect(h.supervisorOrAdmin).not.toHaveBeenCalled()
  })

  it('refuses a plain guard before touching the database', async () => {
    asGuard()
    await expect(searchEmployees('test guard')).rejects.toThrow(/Forbidden/)
    expect(empCalls()).toHaveLength(0)
  })

  it('an anonymous caller is redirected, not swallowed into the supervisor path', async () => {
    asAnonymous()
    await expect(searchEmployees('test guard')).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_REDIRECT') })
    expect(h.supervisorOrAdmin).not.toHaveBeenCalled()
    expect(empCalls()).toHaveLength(0)
  })

  it('selects only the picker columns (no government ids, pay or contact fields)', async () => {
    asSupervisor([DET_A])
    await searchEmployees('test guard')
    const cols = empCalls().filter((c) => c.method === 'select').map((c) => String(c.args[0]))
    expect(cols.length).toBeGreaterThan(0)
    for (const c of cols) {
      expect(c).toBe('id, full_name, position, guard_code, status, photo_url, detachment_id, detachments!detachment_id(name)')
    }
  })
})

describe('searchEmployees id lookup (picker recents)', () => {
  const ID_IN = '33333333-3333-4333-8333-333333333333'
  const ID_OUT = '44444444-4444-4444-8444-444444444444'
  const ID_GONE = '55555555-5555-4555-8555-555555555555'
  const row = (id: string, detachment_id: string | null, extra: Record<string, unknown> = {}) => ({
    id, full_name: 'Test Guard ' + id.slice(0, 2), position: 'SG', guard_code: '1', status: 'active', photo_url: null,
    detachment_id, detachments: detachment_id ? { name: 'Det ' + detachment_id.slice(0, 2) } : null, ...extra,
  })

  it('returns an in-scope recent and withholds one outside the supervisor detachments', async () => {
    asSupervisor([DET_A])
    h.filterRows = true
    h.rows = [row(ID_IN, DET_A), row(ID_OUT, DET_OTHER)]
    const res = await searchEmployees('', { ids: [ID_IN, ID_OUT] })
    expect(res.map((r) => r.id)).toEqual([ID_IN])
    expect(filtered('in', 'id', [ID_IN, ID_OUT])).toBe(true)
    expect(filtered('in', 'detachment_id', [DET_A])).toBe(true)
  })

  it('applies the current picker filters to the id query', async () => {
    asSaOrAdmin()
    await searchEmployees('', { ids: [ID_IN], employeeTypes: ['guard'], activeOnly: true })
    expect(filtered('in', 'employee_type', ['guard'])).toBe(true)
    expect(filtered('not', 'status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)).toBe(true)
  })

  it('a historical recent keeps its last closed detachment label and no current detachment_id', async () => {
    asSaOrAdmin()
    h.rows = [row(ID_GONE, null, { status: 'resigned' })]
    h.lastDets.mockResolvedValue(new Map([[ID_GONE, { detachmentName: 'Det Last' }]]))
    const res = await searchEmployees('', { ids: [ID_GONE], activeOnly: false })
    expect(res).toHaveLength(1)
    expect(res[0].detachment_id).toBeNull()
    expect(res[0].detachment_name).toBe('Det Last')
  })

  // Catches: the last-site label going blank at either call site, or a service-role lookup for ids the gated query did not return.
  it('looks the last closed detachment up with the service role, for the returned ids only', async () => {
    asSaOrAdmin()
    h.rows = [row(ID_GONE, null, { status: 'resigned' }), row(ID_IN, DET_A)]
    await searchEmployees('test guard')
    expect(h.lastDets.mock.calls).toEqual([[h.admin, [ID_GONE]]])
    h.lastDets.mockClear()
    await getEmployeeById(ID_GONE)
    expect(h.lastDets.mock.calls).toEqual([[h.admin, [ID_GONE]]])
  })
})

// Failure caught: a provisional placeholder guard is offered where the caller asked for real people only (or vanishes from every other picker).
describe('searchEmployees excludePlaceholders', () => {
  const placeholderFilters = () => empCalls().filter((c) => c.method === 'eq' && c.args[0] === 'is_placeholder')

  it('filters every query when asked, and none when not', async () => {
    asSaOrAdmin()
    await searchEmployees('G-100', { excludePlaceholders: true })
    // name, current-code and previous-code paths
    expect(placeholderFilters().map((c) => c.args)).toEqual(Array(3).fill(['is_placeholder', false]))
    h.calls.length = 0
    await searchEmployees('G-100')
    expect(placeholderFilters()).toEqual([])
  })
})

// Failure caught: a picker for one client's store offers another client's guard, on any of its four queries, or every other picker is narrowed.
describe('searchEmployees clientId', () => {
  const CLIENT = '66666666-6666-4666-8666-666666666666'
  const selects = () => empCalls().filter((c) => c.method === 'select').map((c) => String(c.args[0]))
  const byClient = () => empCalls().filter((c) => c.method === 'eq' && c.args[0] === 'detachments.client_id')
  const inner = 'id, full_name, position, guard_code, status, photo_url, detachment_id, detachments!detachment_id!inner(name)'

  it('joins to the client on every query when asked, and changes nothing when not', async () => {
    asSaOrAdmin()
    // name, current-code and previous-code paths
    await searchEmployees('G-100', { clientId: CLIENT })
    expect(selects()).toEqual(Array(3).fill(inner))
    expect(byClient().map((c) => c.args[1])).toEqual(Array(3).fill(CLIENT))

    h.calls.length = 0
    await searchEmployees('', { ids: [DET_A], clientId: CLIENT })
    expect(selects()).toEqual([inner])
    expect(byClient()).toHaveLength(1)

    h.calls.length = 0
    await searchEmployees('G-100')
    await searchEmployees('', { ids: [DET_A] })
    expect(selects()).toHaveLength(4)
    expect(selects().some((c) => c.includes('!inner'))).toBe(false)
    expect(byClient()).toEqual([])
  })
})
