import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ client: {} as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))

import { loadOffScreenLicenseChanges } from '../queries'

type Call = { select: string; eq: unknown[][]; gte: unknown[]; orders: unknown[][]; ranges: unknown[][]; limit?: number }
// .select().eq().gte().order()...range() is the paged read; .select().order()...limit(1) is the tracking-start read.
function fakeClient(opts: { rows?: unknown[]; first?: unknown; rowsError?: unknown; firstError?: unknown; status?: number }) {
  const calls: Call[] = []
  const from = (table: string) => ({
    select: (select: string) => {
      expect(table).toBe('doc201_license_changes')
      const c: Call = { select, eq: [], gte: [], orders: [], ranges: [] }
      calls.push(c)
      const q: any = {
        eq: (...a: unknown[]) => { c.eq.push(a); return q },
        gte: (...a: unknown[]) => { c.gte = a; return q },
        order: (...a: unknown[]) => { c.orders.push(a); return q },
        range: async (...a: unknown[]) => { c.ranges.push(a); return { data: opts.rowsError ? null : (opts.rows ?? []), error: opts.rowsError ?? null, status: opts.status ?? 200 } },
        limit: async (n: number) => { c.limit = n; return { data: opts.firstError ? null : (opts.first === undefined ? [] : [{ recorded_at: opts.first }]), error: opts.firstError ?? null } },
      }
      return q
    },
  })
  return { client: { from }, calls }
}

const dbRow = (over: Record<string, unknown> = {}) => ({
  id: 7, employee_id: 'e1', old_expiry: '2026-03-01', new_expiry: '2028-03-01', changed_at: '2026-11-12T03:00:00Z',
  employees: { full_name: 'Test Guard', guard_code: 'G-0001' }, ...over,
})

describe('loadOffScreenLicenseChanges', () => {
  it('reads only writer=other from Monday 00:00 PHT of the oldest week, id desc with no appended tiebreak, embeds the guard, and reads the earliest recorded_at', async () => {
    const f = fakeClient({ rows: [dbRow({ id: 9 }), dbRow()], first: '2026-10-01T00:00:00Z' })
    h.client = f.client
    const out = await loadOffScreenLicenseChanges('2026-11-17')
    expect(out).toEqual({
      ok: true,
      trackingStart: '2026-10-01T00:00:00Z',
      rows: [
        { id: '9', employeeId: 'e1', guardName: 'Test Guard', guardCode: 'G-0001', changedAt: '2026-11-12T03:00:00Z', oldExpiry: '2026-03-01', newExpiry: '2028-03-01' },
        { id: '7', employeeId: 'e1', guardName: 'Test Guard', guardCode: 'G-0001', changedAt: '2026-11-12T03:00:00Z', oldExpiry: '2026-03-01', newExpiry: '2028-03-01' },
      ],
    })
    const rows = f.calls.find((c) => c.ranges.length > 0)!
    expect(rows.select).toContain('employees!employee_id(full_name, guard_code)')
    expect(rows.eq).toEqual([['writer', 'other']])
    expect(rows.gte).toEqual(['changed_at', '2026-09-27T16:00:00.000Z']) // Mon 28 Sep 2026 00:00 PHT
    expect(rows.orders).toEqual([['id', { ascending: false }]])
    const first = f.calls.find((c) => c.limit === 1)!
    expect(first.select).toBe('recorded_at')
    expect(first.eq).toEqual([])
    expect(first.orders).toEqual([['recorded_at', { ascending: true }], ['id', { ascending: true }]])
  })

  it('an empty log has no tracking start', async () => {
    h.client = fakeClient({}).client
    expect(await loadOffScreenLicenseChanges('2026-11-17')).toEqual({ ok: true, rows: [], trackingStart: null })
  })

  it.each([
    ['rows read fails', { rowsError: { message: 'x', code: '42P01' } }],
    ['tracking-start read fails', { rows: [dbRow()], firstError: { message: 'x' } }],
    ['request never reached the server', { rows: [], status: 0 }],
  ])('%s: unavailable, never an empty or zero result', async (_n, opts) => {
    h.client = fakeClient(opts).client
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await loadOffScreenLicenseChanges('2026-11-17')).toEqual({ ok: false })
    expect(err).toHaveBeenCalled()
    expect(JSON.stringify(err.mock.calls[0][0])).not.toContain('42P01')
    err.mockRestore()
  })
})
