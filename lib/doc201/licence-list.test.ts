import { describe, expect, it, vi } from 'vitest'
import { loadAllLicenceRows, loadLicenceRows, loadNoDateCount, parseLicenceListParams, parseLicenceSort, type LicenceListParams } from './licence-list'

const TODAY = '2026-11-14'
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'

describe('parseLicenceListParams', () => {
  it('a repeated ?sort= (Next.js passes an array) falls back to the default instead of throwing', () => {
    expect(parseLicenceSort(['name:asc', 'name:desc'])).toBe('expiry:asc')
  })
  it('month = the whole month, inclusive', () => {
    expect(parseLicenceListParams({ month: '2026-12' }, TODAY)).toMatchObject({ from: '2026-12-01', to: '2026-12-31', expiredOnly: false, includePending: false })
  })
  it('month + from (the current month): from wins, so today stays in', () => {
    expect(parseLicenceListParams({ month: '2026-11', from: '2026-11-14' }, TODAY)).toMatchObject({ from: '2026-11-14', to: '2026-11-30' })
  })
  it('a from outside the month is ignored (a link can only narrow within the month)', () => {
    expect(parseLicenceListParams({ month: '2026-11', from: '2026-10-01' }, TODAY)).toMatchObject({ from: '2026-11-01', to: '2026-11-30' })
  })
  it('window=expired is the Expired list, unbounded', () => {
    expect(parseLicenceListParams({ window: 'expired' }, TODAY)).toMatchObject({ expiredOnly: true, from: null, to: null })
  })
  it('window=7 / 14 (the Expiring soon strip) = today .. today + n, inclusive', () => {
    expect(parseLicenceListParams({ window: '7' }, TODAY)).toMatchObject({ from: TODAY, to: '2026-11-21', expiredOnly: false })
    expect(parseLicenceListParams({ window: '14' }, TODAY)).toMatchObject({ from: TODAY, to: '2026-11-28', expiredOnly: false })
  })
  it('window=30 / 60 / 90 = today .. today + n; an unknown window is ignored', () => {
    expect(parseLicenceListParams({ window: '30' }, TODAY)).toMatchObject({ from: TODAY, to: '2026-12-14', expiredOnly: false })
    expect(parseLicenceListParams({ window: '90' }, TODAY)).toMatchObject({ from: TODAY, to: '2027-02-12' })
    expect(parseLicenceListParams({ window: '8' }, TODAY)).toMatchObject({ from: null, to: null, expiredOnly: false })
  })
  it('pending defaults to 0; 1 includes renewals in review', () => {
    expect(parseLicenceListParams({}, TODAY).includePending).toBe(false)
    expect(parseLicenceListParams({ pending: '0' }, TODAY).includePending).toBe(false)
    expect(parseLicenceListParams({ pending: '1' }, TODAY).includePending).toBe(true)
  })
  it('per_page: 10/15/25/50/100, anything else = 15; page is a positive integer', () => {
    expect(parseLicenceListParams({ per_page: '50' }, TODAY).perPage).toBe(50)
    expect(parseLicenceListParams({ per_page: '7' }, TODAY).perPage).toBe(15)
    expect(parseLicenceListParams({ per_page: 'x' }, TODAY).perPage).toBe(15)
    expect(parseLicenceListParams({ page: '3' }, TODAY).page).toBe(3)
    expect(parseLicenceListParams({ page: '0' }, TODAY).page).toBe(1)
    expect(parseLicenceListParams({ page: '-2' }, TODAY).page).toBe(1)
  })
  it('sort is allowlisted, detachment must be a uuid, q is trimmed', () => {
    expect(parseLicenceListParams({ sort: 'name:desc' }, TODAY).sort).toBe('name:desc')
    expect(parseLicenceListParams({ sort: 'name; drop' }, TODAY).sort).toBe('expiry:asc')
    for (const k of ['code', 'status', 'renewal', 'hard_copy']) {
      expect(parseLicenceListParams({ sort: k + ':asc' }, TODAY).sort).toBe(k + ':asc')
      expect(parseLicenceListParams({ sort: k + ':desc' }, TODAY).sort).toBe(k + ':desc')
    }
    expect(parseLicenceListParams({ sort: 'hardcopy:asc' }, TODAY).sort).toBe('expiry:asc')
    expect(parseLicenceListParams({ sort: 'code' }, TODAY).sort).toBe('expiry:asc')
    expect(parseLicenceListParams({}, TODAY).sort).toBe('expiry:asc')
    expect(parseLicenceListParams({ detachment: A }, TODAY).detachmentId).toBe(A)
    expect(parseLicenceListParams({ detachment: 'nope' }, TODAY).detachmentId).toBeNull()
    expect(parseLicenceListParams({ q: '  cruz  ' }, TODAY).q).toBe('cruz')
    expect(parseLicenceListParams({ q: '   ' }, TODAY).q).toBeNull()
  })
  it('window=nodate is the no-licence-date list: no bounds, not expired-only, and it wins over month / from', () => {
    expect(parseLicenceListParams({ window: 'nodate' }, TODAY)).toMatchObject({ noDate: true, from: null, to: null, expiredOnly: false })
    expect(parseLicenceListParams({ window: 'nodate', month: '2026-12', from: '2026-12-05' }, TODAY)).toMatchObject({ noDate: true, from: null, to: null })
    expect(parseLicenceListParams({ window: 'expired' }, TODAY).noDate).toBe(false)
    expect(parseLicenceListParams({}, TODAY).noDate).toBe(false)
  })
  it('the nodate window has no Expiry order: sort=expiry (explicit or default) becomes name:asc; the other sorts survive', () => {
    expect(parseLicenceListParams({ window: 'nodate' }, TODAY).sort).toBe('name:asc')
    expect(parseLicenceListParams({ window: 'nodate', sort: 'expiry:desc' }, TODAY).sort).toBe('name:asc')
    expect(parseLicenceListParams({ window: 'nodate', sort: 'detachment:desc' }, TODAY).sort).toBe('detachment:desc')
    expect(parseLicenceListParams({ window: 'nodate', sort: 'status:desc' }, TODAY).sort).toBe('status:desc')
    expect(parseLicenceListParams({ window: 'nodate', sort: 'hard_copy:desc' }, TODAY).sort).toBe('name:asc')
    expect(parseLicenceListParams({ window: 'nodate', sort: 'name:desc', pending: '1', q: 'cruz' }, TODAY)).toMatchObject({ sort: 'name:desc', includePending: true, q: 'cruz' })
    expect(parseLicenceListParams({ window: 'expired', sort: 'expiry:desc' }, TODAY).sort).toBe('expiry:desc')
  })
  it('a malformed month or from is ignored', () => {
    expect(parseLicenceListParams({ month: '2026-13' }, TODAY)).toMatchObject({ from: null, to: null })
    expect(parseLicenceListParams({ from: '2026-02-30' }, TODAY)).toMatchObject({ from: null })
  })
})

const params = (over: Partial<LicenceListParams> = {}): LicenceListParams => ({
  ...parseLicenceListParams({}, TODAY), ...over,
})
const rpcRow = (n: number, total: number) => ({
  employee_id: `e${n}`, full_name: `Guard ${n}`, guard_code: `G${n}`, status: 'on_duty', detachment_id: A, detachment_name: 'Site A',
  licence_expiry_date: '2026-12-01', renewal_in_review: false, submission_marker_missing: false,
  hard_copy_state: 'missing', last_notice_at: null, total_count: String(total),
})

describe('loadLicenceRows', () => {
  it('an empty supervisor scope returns nothing without calling the database', async () => {
    const admin = { rpc: vi.fn() }
    expect(await loadLicenceRows(admin, TODAY, params(), { all: false, detachmentIds: [] })).toEqual({ rows: [], total: 0 })
    expect(admin.rpc).not.toHaveBeenCalled()
  })
  it('a detachment filter outside the scope narrows to nothing (no call), inside it narrows to that one', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: [rpcRow(1, 1)], error: null })) }
    expect(await loadLicenceRows(admin, TODAY, params({ detachmentId: B }), { all: false, detachmentIds: [A] })).toEqual({ rows: [], total: 0 })
    expect(admin.rpc).not.toHaveBeenCalled()
    await loadLicenceRows(admin, TODAY, params({ detachmentId: A }), { all: false, detachmentIds: [A, B] })
    expect(admin.rpc).toHaveBeenCalledWith('doc201_licence_due_rows', expect.objectContaining({ p_scope: [A], p_all: false }))
  })
  it('the admin scope sends p_all true (no array); an admin detachment filter becomes a scope of one', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: [], error: null })) }
    await loadLicenceRows(admin, TODAY, params(), { all: true })
    expect(admin.rpc).toHaveBeenLastCalledWith('doc201_licence_due_rows', expect.objectContaining({ p_all: true, p_scope: null, p_limit: 15, p_offset: 0, p_today: TODAY }))
    await loadLicenceRows(admin, TODAY, params({ detachmentId: A }), { all: true })
    expect(admin.rpc).toHaveBeenLastCalledWith('doc201_licence_due_rows', expect.objectContaining({ p_all: false, p_scope: [A] }))
  })
  it('maps rows, reads the total, and pages by perPage', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: [rpcRow(1, 40), rpcRow(2, 40)], error: null })) }
    const res = await loadLicenceRows(admin, TODAY, params({ page: 2, perPage: 10 }), { all: true })
    expect(admin.rpc).toHaveBeenCalledWith('doc201_licence_due_rows', expect.objectContaining({ p_limit: 10, p_offset: 10 }))
    expect(res.total).toBe(40)
    expect(res.rows[0]).toMatchObject({ employeeId: 'e1', fullName: 'Guard 1', licenceExpiryDate: '2026-12-01', commanderName: null, hardCopyState: 'missing', lastNoticeAt: null })
  })
  it('past the last page: no rows, but the real total', async () => {
    const rpc = vi.fn(async (_n: string, a: { p_offset: number }) => ({ data: a.p_offset > 0 ? [] : [rpcRow(1, 3)], error: null }))
    expect(await loadLicenceRows({ rpc }, TODAY, params({ page: 9 }), { all: true })).toEqual({ rows: [], total: 3 })
  })
  it('an RPC error throws (fail closed) with a constant message', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: null, error: { message: 'secret detail' } })) }
    await expect(loadLicenceRows(admin, TODAY, params(), { all: true })).rejects.toThrow('doc201_licence_due_rows failed')
  })
})

describe('loadAllLicenceRows', () => {
  it('reads every page: 2,350 rows = 3 calls, each row once', async () => {
    const rpc = vi.fn(async (_n: string, a: { p_limit: number; p_offset: number }) => {
      const n = Math.max(0, Math.min(a.p_limit, 2350 - a.p_offset))
      return { data: Array.from({ length: n }, (_, i) => rpcRow(a.p_offset + i, 2350)), error: null }
    })
    const rows = await loadAllLicenceRows({ rpc }, TODAY, params({ page: 4, perPage: 10 }), { all: true })
    expect(rpc).toHaveBeenCalledTimes(3)
    expect(rows).toHaveLength(2350)
    expect(new Set(rows.map((r) => r.employeeId)).size).toBe(2350)
    expect(rpc.mock.calls.map((c) => (c[1] as { p_offset: number }).p_offset)).toEqual([0, 1000, 2000])
  })
  it('a failing later page throws, never a short list', async () => {
    let call = 0
    const rpc = vi.fn(async () => {
      call += 1
      return call === 1 ? { data: Array.from({ length: 1000 }, (_, i) => rpcRow(i, 1500)), error: null } : { data: null, error: { message: 'x' } }
    })
    await expect(loadAllLicenceRows({ rpc }, TODAY, params(), { all: true })).rejects.toThrow('doc201_licence_due_rows failed')
  })
  it('a short read (rows vanish mid-export) throws rather than returning a partial list', async () => {
    // Every later chunk is empty (also on the restart): the first chunk alone never passes for the whole list.
    const rpc = vi.fn(async (_n: string, a: { p_offset: number }) => ({
      data: a.p_offset === 0 ? Array.from({ length: 1000 }, (_, i) => rpcRow(i, 1500)) : [], error: null,
    }))
    await expect(loadAllLicenceRows({ rpc }, TODAY, params(), { all: true })).rejects.toThrow('incomplete')
  })
  // A licence date edited between two chunk reads moves a guard across the boundary: it comes back twice and another is dropped, while the
  // row count still matches the total. The read restarts once, then fails closed.
  const driftingRpc = (driftingAttempts: number) => {
    let attempt = 0
    return vi.fn(async (_n: string, a: { p_limit: number; p_offset: number }) => {
      if (a.p_offset === 0) attempt += 1
      const drift = attempt <= driftingAttempts && a.p_offset > 0
      const n = Math.max(0, Math.min(a.p_limit, 1500 - a.p_offset))
      const data = Array.from({ length: n }, (_, i) => rpcRow(a.p_offset + i, 1500))
      if (drift) data[0] = rpcRow(5, 1500) // a first-chunk guard again, instead of e1000
      return { data, error: null }
    })
  }
  it('a guard repeated across chunks restarts the read once and returns the clean list', async () => {
    const rpc = driftingRpc(1)
    const rows = await loadAllLicenceRows({ rpc }, TODAY, params(), { all: true })
    expect(rpc).toHaveBeenCalledTimes(4)
    expect(rows).toHaveLength(1500)
    expect(new Set(rows.map((r) => r.employeeId)).size).toBe(1500)
  })
  it('a guard repeated on the restart too throws, never a list with a duplicate or missing guard', async () => {
    const rpc = driftingRpc(2)
    await expect(loadAllLicenceRows({ rpc }, TODAY, params(), { all: true })).rejects.toThrow('incomplete')
    expect(rpc).toHaveBeenCalledTimes(4)
  })
  it('a total that changes between chunks restarts the read', async () => {
    let attempt = 0
    const rpc = vi.fn(async (_n: string, a: { p_limit: number; p_offset: number }) => {
      if (a.p_offset === 0) attempt += 1
      const total = attempt === 1 && a.p_offset > 0 ? 1501 : 1500
      const n = Math.max(0, Math.min(a.p_limit, 1500 - a.p_offset))
      return { data: Array.from({ length: n }, (_, i) => rpcRow(a.p_offset + i, total)), error: null }
    })
    expect(await loadAllLicenceRows({ rpc }, TODAY, params(), { all: true })).toHaveLength(1500)
    expect(rpc).toHaveBeenCalledTimes(4)
  })
  it('an empty supervisor scope is an empty export without a call; an empty result is an empty list', async () => {
    const none = { rpc: vi.fn() }
    expect(await loadAllLicenceRows(none, TODAY, params(), { all: false, detachmentIds: [] })).toEqual([])
    expect(none.rpc).not.toHaveBeenCalled()
    expect(await loadAllLicenceRows({ rpc: vi.fn(async () => ({ data: [], error: null })) }, TODAY, params(), { all: true })).toEqual([])
  })
})

const noDateParams = (over: Partial<LicenceListParams> = {}) => params({ ...parseLicenceListParams({ window: 'nodate' }, TODAY), ...over })
const noDateRpcRow = (n: number, total: number) => ({ ...rpcRow(n, total), licence_expiry_date: null, hard_copy_state: null })

describe('the no-licence-date list (window=nodate)', () => {
  it('calls doc201_licence_no_date_rows with exactly its 7 params: no p_today / p_from / p_to / p_expired_only', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: [], error: null })) }
    await loadLicenceRows(admin, TODAY, noDateParams({ q: 'cruz', includePending: true }), { all: true })
    expect(admin.rpc).toHaveBeenCalledTimes(1)
    const [fn, args] = admin.rpc.mock.calls[0] as unknown as [string, Record<string, unknown>]
    expect(fn).toBe('doc201_licence_no_date_rows')
    expect(args).toEqual({ p_include_pending: true, p_scope: null, p_all: true, p_search: 'cruz', p_sort: 'name:asc', p_limit: 15, p_offset: 0 })
  })
  it('the calendar lists still call doc201_licence_due_rows (unchanged)', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: [], error: null })) }
    await loadLicenceRows(admin, TODAY, params(), { all: true })
    expect(admin.rpc).toHaveBeenCalledWith('doc201_licence_due_rows', expect.objectContaining({ p_today: TODAY }))
  })
  it('a null licence date maps through (and a null last notice)', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: [noDateRpcRow(1, 1)], error: null })) }
    const res = await loadLicenceRows(admin, TODAY, noDateParams(), { all: true })
    expect(res.rows[0]).toMatchObject({ employeeId: 'e1', licenceExpiryDate: null, lastNoticeAt: null, hardCopyState: null })
    expect(res.total).toBe(1)
  })
  it('keeps the scope rules: admin = p_all, empty portal scope = no call, out-of-scope detachment = nothing, in-scope = intersected', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: [], error: null })) }
    expect(await loadLicenceRows(admin, TODAY, noDateParams(), { all: false, detachmentIds: [] })).toEqual({ rows: [], total: 0 })
    expect(await loadLicenceRows(admin, TODAY, noDateParams({ detachmentId: B }), { all: false, detachmentIds: [A] })).toEqual({ rows: [], total: 0 })
    expect(admin.rpc).not.toHaveBeenCalled()
    await loadLicenceRows(admin, TODAY, noDateParams(), { all: false, detachmentIds: [A, B] })
    expect(admin.rpc).toHaveBeenLastCalledWith('doc201_licence_no_date_rows', expect.objectContaining({ p_all: false, p_scope: [A, B] }))
    await loadLicenceRows(admin, TODAY, noDateParams({ detachmentId: A }), { all: false, detachmentIds: [A, B] })
    expect(admin.rpc).toHaveBeenLastCalledWith('doc201_licence_no_date_rows', expect.objectContaining({ p_all: false, p_scope: [A] }))
    await loadLicenceRows(admin, TODAY, noDateParams({ detachmentId: A }), { all: true })
    expect(admin.rpc).toHaveBeenLastCalledWith('doc201_licence_no_date_rows', expect.objectContaining({ p_all: false, p_scope: [A] }))
  })
  it('an RPC error throws a constant message that names the function, never the database text', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: null, error: { message: 'secret detail' } })) }
    const err = await loadLicenceRows(admin, TODAY, noDateParams(), { all: true }).catch((e: Error) => e)
    expect((err as Error).message).toBe('doc201_licence_no_date_rows failed')
  })
  it('the export read pages in chunks of 1,000 through the same function', async () => {
    const rpc = vi.fn(async (_n: string, a: { p_limit: number; p_offset: number }) => {
      const n = Math.max(0, Math.min(a.p_limit, 1500 - a.p_offset))
      return { data: Array.from({ length: n }, (_, i) => noDateRpcRow(a.p_offset + i, 1500)), error: null }
    })
    const rows = await loadAllLicenceRows({ rpc }, TODAY, noDateParams(), { all: true })
    expect(rows).toHaveLength(1500)
    expect(rpc.mock.calls.map((c) => [c[0], (c[1] as { p_offset: number }).p_offset])).toEqual([['doc201_licence_no_date_rows', 0], ['doc201_licence_no_date_rows', 1000]])
  })
  it('an inconsistent chunked read names the no-date function in its failure', async () => {
    const rpc = vi.fn(async (_n: string, a: { p_offset: number }) => ({ data: a.p_offset === 0 ? Array.from({ length: 1000 }, (_, i) => noDateRpcRow(i, 1500)) : [], error: null }))
    await expect(loadAllLicenceRows({ rpc }, TODAY, noDateParams(), { all: true })).rejects.toThrow('doc201_licence_no_date_rows returned an incomplete list')
  })
})

describe('loadNoDateCount', () => {
  it('reads one row of the no-date list with the detachment + pending filters and ignores the search, then returns total', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: [noDateRpcRow(1, 36)], error: null })) }
    const n = await loadNoDateCount(admin, TODAY, params({ includePending: true, q: 'cruz', from: '2026-12-01', to: '2026-12-31', expiredOnly: true, page: 4 }), { all: true })
    expect(n).toBe(36)
    expect(admin.rpc).toHaveBeenCalledWith('doc201_licence_no_date_rows', { p_include_pending: true, p_scope: null, p_all: true, p_search: null, p_sort: 'name:asc', p_limit: 1, p_offset: 0 })
  })
  it('0 when the list is empty', async () => {
    expect(await loadNoDateCount({ rpc: vi.fn(async () => ({ data: [], error: null })) }, TODAY, params(), { all: true })).toBe(0)
  })
  it('null (not 0, not a throw) when the read fails: a badge never fails the page', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: null, error: { message: 'x' } })) }
    expect(await loadNoDateCount(admin, TODAY, params(), { all: true })).toBeNull()
    expect(await loadNoDateCount({ rpc: vi.fn(async () => { throw new Error('network') }) }, TODAY, params(), { all: true })).toBeNull()
  })
  it('logs a failed read once with a constant message and the Error object, never .message, and still returns null', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const boom = new Error('network')
      expect(await loadNoDateCount({ rpc: vi.fn(async () => { throw boom }) }, TODAY, params(), { all: true })).toBeNull()
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith('[doc201] loadNoDateCount', { error: boom })
    } finally {
      spy.mockRestore()
    }
  })
  it('never widens the portal scope: no scope = 0 without a call; a foreign detachment filter = 0 without a call; scope ids are what is sent', async () => {
    const admin = { rpc: vi.fn(async () => ({ data: [noDateRpcRow(1, 2)], error: null })) }
    expect(await loadNoDateCount(admin, TODAY, params(), { all: false, detachmentIds: [] })).toBe(0)
    expect(await loadNoDateCount(admin, TODAY, params({ detachmentId: B }), { all: false, detachmentIds: [A] })).toBe(0)
    expect(admin.rpc).not.toHaveBeenCalled()
    expect(await loadNoDateCount(admin, TODAY, params(), { all: false, detachmentIds: [A] })).toBe(2)
    expect(admin.rpc).toHaveBeenCalledWith('doc201_licence_no_date_rows', expect.objectContaining({ p_all: false, p_scope: [A] }))
  })
})
