import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseGmFilter, serializeGmFilter } from '@/lib/movements/queue-filter'
import { toCsvString } from '@/lib/dashboard/csv-export'

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  assertSectionView: vi.fn(),
  createClient: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: mocks.requireAdmin }))
// ONLY the view-axis gate exists on this mock: if the export ever asked for the edit axis it would be undefined.
vi.mock('@/lib/admin-rbac/require', () => ({ assertSectionView: mocks.assertSectionView }))
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }))

import { exportGuardMovementRows } from '../export-actions'
import { exportColumns } from '../export-columns'
import { readGmRows, readGmExportRows, gmTimestampKey, GM_EXPORT_CAP } from '@/lib/movements/resolve-selection'

type Row = Record<string, unknown> & { id: string; review_status: string; created_at: string }

/** An in-memory stand-in for PostgREST that really APPLIES the filters the queue code chains (eq / gte / lte / is /
 *  or / in / ilike / order / range), so two readers can be compared by what they return, not by what they asked for. */
function fakeDb(view: Row[], employees: Array<{ id: string; guard_code: string }> = []) {
  const stamp = (v: unknown) => Date.parse(String(v))
  const table = (name: string) => {
    let rows: Record<string, unknown>[] = (name === 'employees' ? employees : view) as Record<string, unknown>[]
    const orders: Array<[string, boolean]> = []
    const q: Record<string, unknown> = {}
    const cmp = (col: string, v: string, f: (a: number | string, b: number | string) => boolean) => {
      rows = rows.filter((r) =>
        col === 'effective_date' ? f(String(r[col] ?? ''), v) : r[col] != null && f(stamp(r[col]), stamp(v)),
      )
      return q
    }
    q.select = () => q
    q.eq = (c: string, v: unknown) => { rows = rows.filter((r) => r[c] === v); return q }
    q.gte = (c: string, v: string) => cmp(c, v, (a, b) => a >= b)
    q.lte = (c: string, v: string) => cmp(c, v, (a, b) => a <= b)
    q.is = (c: string, v: null) => { rows = rows.filter((r) => (r[c] ?? null) === v); return q }
    q.in = (c: string, ids: string[]) => { rows = rows.filter((r) => ids.includes(r[c] as string)); return q }
    q.ilike = (c: string, pat: string) => {
      const needle = pat.replace(/%/g, '').toLowerCase()
      rows = rows.filter((r) => String(r[c] ?? '').toLowerCase().includes(needle))
      return q
    }
    q.or = (expr: string) => {
      const name = /guard_full_name\.ilike\.%(.*?)%/.exec(expr)?.[1]?.toLowerCase() ?? ''
      const ids = /guard_id\.in\.\((.*)\)/.exec(expr)?.[1]?.split(',') ?? []
      rows = rows.filter((r) => String(r.guard_full_name ?? '').toLowerCase().includes(name) || ids.includes(r.guard_id as string))
      return q
    }
    q.order = (c: string, o?: { ascending?: boolean }) => { orders.push([c, o?.ascending !== false]); return q }
    const sorted = () =>
      [...rows].sort((a, b) => {
        for (const [c, asc] of orders) {
          const av = c === 'created_at' ? gmTimestampKey(a[c] as string) : (a[c] as string)
          const bv = c === 'created_at' ? gmTimestampKey(b[c] as string) : (b[c] as string)
          if (av !== bv) return (av < bv ? -1 : 1) * (asc ? 1 : -1)
        }
        return 0
      })
    q.range = async (from: number, to: number) => ({ data: sorted().slice(from, to + 1), error: null })
    q.limit = async (n: number) => ({ data: sorted().slice(0, n), error: null })
    return q
  }
  return { from: (name: string) => table(name) }
}

const NOW = '2026-10-09'
const ser = (sp: Record<string, string>) => serializeGmFilter(parseGmFilter(sp, NOW))
const T = (iso: string) => iso

const mv = (over: Partial<Row> & { id: string; review_status: string; created_at: string }): Row => ({
  movement_type: 'assignment_order',
  effective_date: '2026-10-01',
  expected_return: null,
  notes: null,
  reviewed_at: null,
  ao_control_no: null,
  training_warning: null,
  returned_at: null,
  guard_id: 'e1',
  guard_full_name: 'Maria Santos',
  detachment_id: 'd1',
  detachment_name: 'Alpha Mall',
  ...over,
})

const idsOf = (rows: Array<{ id: string }>) => rows.map((r) => r.id)

beforeEach(() => {
  mocks.requireAdmin.mockReset().mockResolvedValue({ id: 'admin' })
  mocks.assertSectionView.mockReset().mockResolvedValue({})
  mocks.createClient.mockReset()
})

describe('Guard Movements CSV export vs select-all matching', () => {
  const employees = [
    { id: 'e1', guard_code: 'G-001' },
    { id: 'e2', guard_code: 'MAR-77' },
    { id: 'e3', guard_code: 'G-003' },
  ]
  const e2 = { guard_id: 'e2', guard_full_name: 'Ron Tito' }
  const e3 = { guard_id: 'e3', guard_full_name: 'Pedro Reyes' }
  const view: Row[] = [
    // pending, created_at range = PHT day 2026-10-09 (UTC 10-08 16:00 .. 10-09 15:59:59.999)
    mv({ id: 'p_in_start', review_status: 'pending', created_at: T('2026-10-08T16:00:00.000Z') }),
    mv({ id: 'p_before', review_status: 'pending', created_at: T('2026-10-08T15:59:59.999Z') }),
    mv({ id: 'p_in_end', review_status: 'pending', created_at: T('2026-10-09T15:59:59.999Z'), ...e2 }),
    mv({ id: 'p_after', review_status: 'pending', created_at: T('2026-10-09T16:00:00.000Z'), ...e2 }),
    mv({ id: 'p_other_guard', review_status: 'pending', created_at: T('2026-10-09T01:00:00.000Z'), ...e3 }),
    // acknowledged: reviewed_at (timestamp column)
    mv({ id: 'a_in', review_status: 'acknowledged', created_at: T('2026-10-01T00:00:00.000Z'), reviewed_at: T('2026-10-09T03:00:00.000Z') }),
    mv({ id: 'a_old', review_status: 'acknowledged', created_at: T('2026-10-02T00:00:00.000Z'), reviewed_at: T('2026-10-08T03:00:00.000Z') }),
    // deployed: effective_date (a date column, compared as a plain YYYY-MM-DD)
    mv({ id: 'd_in', review_status: 'deployed', created_at: T('2026-10-03T00:00:00.000Z'), effective_date: '2026-10-09', ...e2 }),
    mv({ id: 'd_out', review_status: 'deployed', created_at: T('2026-10-04T00:00:00.000Z'), effective_date: '2026-10-10', ...e2 }),
    // borrowed lists ACTIVE loans only
    mv({ id: 'b_active', review_status: 'borrowed', created_at: T('2026-10-05T00:00:00.000Z') }),
    mv({ id: 'b_returned', review_status: 'borrowed', created_at: T('2026-10-06T00:00:00.000Z'), returned_at: '2026-10-07T00:00:00.000Z' }),
    mv({ id: 'c_in', review_status: 'cancelled', created_at: T('2026-09-01T00:00:00.000Z'), ...e2 }),
    mv({ id: 'c_other', review_status: 'cancelled', created_at: T('2026-09-02T00:00:00.000Z'), ...e3 }),
  ]
  // q 'mar' = a NAME hit (Maria Santos, e1) and a CODE hit (MAR-77 -> Ron Tito, e2), never Pedro Reyes.
  const filter = ser({
    q: 'mar',
    pending_from: '2026-10-09', pending_to: '2026-10-09',
    from: '2026-10-09', to: '2026-10-09',
    deployed_from: '2026-10-09', deployed_to: '2026-10-09',
  })
  const EXPECTED = ['p_in_start', 'p_in_end', 'a_in', 'd_in', 'b_active', 'c_in']

  it('returns exactly the id set select-all resolves for the same filter (PHT bounds, timestamp vs date columns, name + code search, per-section ranges)', async () => {
    const db = fakeDb(view, employees)
    mocks.createClient.mockResolvedValue(db)

    const exported = await exportGuardMovementRows(filter)
    const selected = await readGmRows(db, { mode: 'filter', filter, excludedIds: [] })

    expect(selected.ok).toBe(true)
    if (!selected.ok) return
    expect(selected.rows.map((r) => r.id).sort()).toEqual([...EXPECTED].sort())
    expect(exported.truncated).toBe(false)
    expect(exported.rows).toHaveLength(EXPECTED.length)
    // The mapped CSV rows carry no id, so compare ids at the shared reader the action maps from.
    const again = await readGmExportRows(db, filter)
    expect(idsOf(again.rows).sort()).toEqual(idsOf(selected.rows).sort())
  })

  it('maps rows to the export columns, with the guard code looked up and "—" for a missing name or detachment', async () => {
    const db = fakeDb(
      [mv({ id: 'x', review_status: 'cancelled', created_at: '2026-09-01T00:00:00.000Z', guard_full_name: null, detachment_name: null, guard_id: 'e2', notes: 'n', ao_control_no: 'AO-1', movement_type: 'on_sick_leave' })],
      employees,
    )
    mocks.createClient.mockResolvedValue(db)
    const { rows } = await exportGuardMovementRows(ser({}))
    expect(rows).toEqual([
      {
        guard_code: 'MAR-77', guard_name: '—', movement_type: 'on_sick_leave', detachment: '—', status: 'cancelled',
        effective_date: '2026-10-01', expected_return: '', notes: 'n', filed_at: '2026-09-01T00:00:00.000Z',
        reviewed_at: '', ao_control_no: 'AO-1', training_warning: '',
      },
    ])
  })

  it('writes CSV-injection-safe cells (a formula-looking name or note is neutralised by the shared escaper)', async () => {
    const db = fakeDb(
      [mv({ id: 'x', review_status: 'cancelled', created_at: '2026-09-01T00:00:00.000Z', guard_full_name: '=HYPERLINK("http://evil")', notes: '@SUM(A1)' })],
      employees,
    )
    mocks.createClient.mockResolvedValue(db)
    const { rows } = await exportGuardMovementRows(ser({}))
    const csv = toCsvString(rows, exportColumns)
    const dataLine = csv.split('\n')[1]
    expect(dataLine).not.toMatch(/(^|,)"?[=@+-]/) // no cell starts with a formula trigger
    expect(dataLine).toContain("'=HYPERLINK")
    expect(dataLine).toContain("'@SUM(A1)")
  })
})

describe('Guard Movements CSV export cap', () => {
  const pendingRows = (n: number, prefix: string, startMs: number): Row[] =>
    Array.from({ length: n }, (_, i) =>
      mv({
        id: `${prefix}${String(i).padStart(5, '0')}`,
        review_status: 'pending',
        created_at: new Date(startMs + i * 1000).toISOString(),
      }),
    )

  it('exactly 5,000 matches are not truncated; 5,001 are, keeping the 5,000 newest in order', async () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z')
    mocks.createClient.mockResolvedValue(fakeDb(pendingRows(GM_EXPORT_CAP, 'p', base), [{ id: 'e1', guard_code: 'G-001' }]))
    const exact = await exportGuardMovementRows(ser({}))
    expect(exact.rows).toHaveLength(5000)
    expect(exact.truncated).toBe(false)

    mocks.createClient.mockResolvedValue(fakeDb(pendingRows(GM_EXPORT_CAP + 1, 'p', base), [{ id: 'e1', guard_code: 'G-001' }]))
    const over = await exportGuardMovementRows(ser({}))
    expect(over.rows).toHaveLength(5000)
    expect(over.truncated).toBe(true)
    // newest first: the oldest row (p00000) is the one dropped, the newest leads
    const filed = over.rows.map((r) => r.filed_at)
    expect(filed[0]).toBe(new Date(base + 5000 * 1000).toISOString())
    expect(filed[4999]).toBe(new Date(base + 1000).toISOString())
    expect(filed).toEqual([...filed].sort().reverse())
  })

  it('the cap keeps the GLOBALLY newest rows: old rows in an early section never crowd out new rows in a later one', async () => {
    const old = pendingRows(5000, 'old', Date.parse('2025-01-01T00:00:00.000Z'))
    const fresh = Array.from({ length: 10 }, (_, i) =>
      mv({ id: `new${i}`, review_status: 'cancelled', created_at: new Date(Date.parse('2026-10-01T00:00:00.000Z') + i * 1000).toISOString() }),
    )
    mocks.createClient.mockResolvedValue(fakeDb([...old, ...fresh], [{ id: 'e1', guard_code: 'G-001' }]))
    const res = await readGmExportRows(await mocks.createClient(), ser({}))
    expect(res.truncated).toBe(true)
    expect(res.rows).toHaveLength(5000)
    const ids = new Set(idsOf(res.rows))
    for (let i = 0; i < 10; i++) expect(ids.has(`new${i}`)).toBe(true)
    expect(idsOf(res.rows).slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => `new${9 - i}`))
    // the 10 dropped rows are the OLDEST pending ones
    expect(ids.has('old00000')).toBe(false)
    expect(ids.has('old00009')).toBe(false)
    expect(ids.has('old00010')).toBe(true)
  })
})

describe('Guard Movements CSV export order', () => {
  it('reads each section newest first: 5,002 old rows in ONE section never crowd out fresher rows whose ids sort last', async () => {
    const old = Array.from({ length: 5002 }, (_, i) =>
      mv({ id: `a${String(i).padStart(5, '0')}`, review_status: 'pending', created_at: new Date(Date.parse('2025-01-01T00:00:00.000Z') + i * 1000).toISOString() }),
    )
    const fresh = Array.from({ length: 10 }, (_, i) =>
      mv({ id: `zz${i}`, review_status: 'pending', created_at: new Date(Date.parse('2026-10-01T00:00:00.000Z') + i * 1000).toISOString() }),
    )
    const res = await readGmExportRows(fakeDb([...old, ...fresh], []), ser({}))
    expect(res.truncated).toBe(true)
    expect(res.rows).toHaveLength(5000)
    expect(idsOf(res.rows).slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, i) => `zz${9 - i}`))
    // the oldest 12 of the 5,012 are the ones dropped
    const ids = new Set(idsOf(res.rows))
    expect(ids.has('a00011')).toBe(false)
    expect(ids.has('a00012')).toBe(true)
  })

  it('equal created_at: the id breaks the tie, across sections, whichever section holds the smaller id', async () => {
    const at = '2026-10-01T00:00:00.000000+00:00'
    const res = await readGmExportRows(
      fakeDb([
        mv({ id: 'b2', review_status: 'pending', created_at: at }),
        mv({ id: 'a1', review_status: 'cancelled', created_at: at }),
        mv({ id: 'c3', review_status: 'flagged', created_at: at }),
      ], []),
      ser({}),
    )
    expect(idsOf(res.rows)).toEqual(['a1', 'b2', 'c3'])
  })

  it('orders to the microsecond, as Postgres does (a millisecond parse would tie these and fall back to id order)', async () => {
    const res = await readGmExportRows(
      fakeDb([
        mv({ id: 'a_older', review_status: 'pending', created_at: '2026-10-01T00:00:00.000123+00:00' }),
        mv({ id: 'b_newer', review_status: 'cancelled', created_at: '2026-10-01T00:00:00.000456+00:00' }),
        mv({ id: 'c_trimmed', review_status: 'flagged', created_at: '2026-10-01T00:00:00.00046+00:00' }),
      ], []),
      ser({}),
    )
    expect(idsOf(res.rows)).toEqual(['c_trimmed', 'b_newer', 'a_older'])
  })

  it('gmTimestampKey is fixed-width over the shapes PostgREST prints and falls back for other offsets', () => {
    expect(gmTimestampKey('2026-10-01T00:00:00+00:00')).toBe('2026-10-01T00:00:00.000000')
    expect(gmTimestampKey('2026-10-01 00:00:00.5Z')).toBe('2026-10-01T00:00:00.500000')
    expect(gmTimestampKey('2026-10-01T08:00:00.25+08:00')).toBe('2026-10-01T00:00:00.250000')
    expect(gmTimestampKey(null)).toBe('')
  })
})

describe('Guard Movements CSV export gate', () => {
  it('a view-only admin (no edit axis) can export: only requireAdmin + the view axis are asked', async () => {
    mocks.createClient.mockResolvedValue(fakeDb([], []))
    const r = await exportGuardMovementRows(ser({}))
    expect(r).toEqual({ rows: [], truncated: false })
    expect(mocks.requireAdmin).toHaveBeenCalledTimes(1)
    expect(mocks.assertSectionView).toHaveBeenCalledWith('deployment')
  })

  it('a non-admin is refused before any read', async () => {
    mocks.requireAdmin.mockRejectedValue(new Error('Forbidden'))
    await expect(exportGuardMovementRows(ser({}))).rejects.toThrow('Forbidden')
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  it('an admin whose classification cannot view Deployment is refused before any read', async () => {
    mocks.assertSectionView.mockRejectedValue(new Error('Forbidden: no view'))
    await expect(exportGuardMovementRows(ser({}))).rejects.toThrow('Forbidden')
    expect(mocks.createClient).not.toHaveBeenCalled()
  })

  it('a malformed filter is refused, never read as "everything"', async () => {
    mocks.createClient.mockResolvedValue(fakeDb([], []))
    await expect(exportGuardMovementRows({ type: 'all' } as never)).rejects.toThrow('Invalid filter')
  })
})
