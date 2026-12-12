import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ client: {} as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))

import { getLicenseHistory } from '../queries'

type Call = { table: string; select: string; eq: unknown[]; orders: unknown[][]; ranges: unknown[][]; limit?: number }
// A tiny cookie client: .select().eq().order()...range() (the paged read) and .select().order()...limit(1) (the "since" read).
function fakeClient(opts: { rows?: unknown[]; since?: unknown; rowsError?: unknown; sinceError?: unknown; status?: number }) {
  const calls: Call[] = []
  const from = (table: string) => ({
    select: (select: string) => {
      const c: Call = { table, select, eq: [], orders: [], ranges: [] }
      calls.push(c)
      const q: any = {
        eq: (...a: unknown[]) => { c.eq = a; return q },
        order: (...a: unknown[]) => { c.orders.push(a); return q },
        range: async (...a: unknown[]) => { c.ranges.push(a); return { data: opts.rowsError ? null : (opts.rows ?? []), error: opts.rowsError ?? null, status: opts.status ?? 200 } },
        limit: async (n: number) => { c.limit = n; return { data: opts.sinceError ? null : (opts.since === undefined ? [] : [{ changed_at: opts.since }]), error: opts.sinceError ?? null } },
      }
      return q
    },
  })
  return { client: { from }, calls }
}

const dbRow = (over: Record<string, unknown> = {}) => ({
  id: 7, old_expiry: '2026-03-01', new_expiry: '2028-03-01', writer: 'apply_renewal', ledger_conflicted: false,
  changed_at: '2026-11-12T03:00:00Z', recorded_at: '2026-11-12T03:00:01Z', ...over,
})

describe('getLicenseHistory', () => {
  it('reads the employee`s changes newest first (own id desc, no appended tiebreak) and maps plain rows', async () => {
    const f = fakeClient({ rows: [dbRow({ id: 8, writer: 'ledger_backfill', old_expiry: null, ledger_conflicted: true }), dbRow()], since: '2026-10-01T00:00:00Z' })
    h.client = f.client
    const out = await getLicenseHistory('emp-1')
    expect(out).toEqual({
      ok: true,
      since: '2026-10-01T00:00:00Z',
      rows: [
        { id: '8', oldExpiry: null, newExpiry: '2028-03-01', writer: 'ledger_backfill', ledgerConflicted: true, changedAt: '2026-11-12T03:00:00Z', recordedAt: '2026-11-12T03:00:01Z' },
        { id: '7', oldExpiry: '2026-03-01', newExpiry: '2028-03-01', writer: 'apply_renewal', ledgerConflicted: false, changedAt: '2026-11-12T03:00:00Z', recordedAt: '2026-11-12T03:00:01Z' },
      ],
    })
    const rows = f.calls.find((c) => c.ranges.length > 0)!
    expect(rows.table).toBe('doc201_license_changes')
    expect(rows.select).toBe('id, old_expiry, new_expiry, writer, ledger_conflicted, changed_at, recorded_at')
    expect(rows.eq).toEqual(['employee_id', 'emp-1'])
    expect(rows.orders).toEqual([['id', { ascending: false }]]) // fetchAllRows with { tiebreak: null }: nothing appended after id desc
    const since = f.calls.find((c) => c.limit === 1)!
    expect(since.eq).toEqual([])
    expect(since.orders).toEqual([['changed_at', { ascending: true }], ['id', { ascending: true }]])
  })

  it('an empty table has no "since"', async () => {
    h.client = fakeClient({ rows: [] }).client
    expect(await getLicenseHistory('emp-1')).toEqual({ ok: true, rows: [], since: null })
  })

  it('a failed history read is unavailable with a fixed text, never the exception text', async () => {
    h.client = fakeClient({ rowsError: { message: 'relation "doc201_license_changes" does not exist', code: '42P01' } }).client
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = await getLicenseHistory('emp-1')
    expect(out).toEqual({ ok: false, error: 'Licence history unavailable' })
    expect(JSON.stringify(out)).not.toContain('42P01')
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })

  it('a failed "since" read hides only the footer: the rows still come back, since is null', async () => {
    h.client = fakeClient({ rows: [dbRow()], sinceError: { message: 'boom' } }).client
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = await getLicenseHistory('emp-1')
    expect(out).toEqual({ ok: true, since: null, rows: [expect.objectContaining({ id: '7' })] })
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })

  it('a read that never reached the server is unavailable, not an empty history', async () => {
    h.client = fakeClient({ rows: [], status: 0 }).client
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await getLicenseHistory('emp-1')).toEqual({ ok: false, error: 'Licence history unavailable' })
    err.mockRestore()
  })
})
