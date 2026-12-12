import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('server-only', () => ({}))

type Call = { target: string; kind: 'rpc' | 'from'; args?: unknown; ops: Array<[string, unknown[]]> }
let calls: Call[] = []
let rpcRows: Record<string, Record<string, unknown>[]> = {}
let tableRows: Record<string, Record<string, unknown>[]> = {}
// target → page index (0-based) at which the read fails
let failAtPage: Record<string, number> = {}
let failTable: Record<string, string> = {}

function builder(target: string, kind: 'rpc' | 'from', args?: unknown) {
  const call: Call = { target, kind, args, ops: [] }
  calls.push(call)
  const b: Record<string, unknown> = {}
  let range: [number, number] | null = null
  const filters: Array<(r: Record<string, unknown>) => boolean> = []
  for (const m of ['select', 'gte', 'lte', 'eq', 'order']) b[m] = (...a: unknown[]) => { call.ops.push([m, a]); return b }
  // `.in` really filters, so chunked reads return each row once (and a missing chunk loses rows).
  b.in = (col: string, vals: unknown[]) => { call.ops.push(['in', [col, vals]]); filters.push((r) => vals.includes(r[col])); return b }
  b.range = (from: number, to: number) => { call.ops.push(['range', [from, to]]); range = [from, to]; return b }
  b.then = (resolve: (v: { data: unknown[] | null; error: { message: string } | null }) => void) => {
    if (failTable[target]) return resolve({ data: null, error: { message: failTable[target] } })
    const all = ((kind === 'rpc' ? rpcRows[target] : tableRows[target]) ?? []).filter((r) => filters.every((f) => f(r)))
    const page = range ? Math.floor(range[0] / (range[1] - range[0] + 1)) : 0
    if (failAtPage[target] !== undefined && page === failAtPage[target]) {
      return resolve({ data: null, error: { message: `boom page ${page}` } })
    }
    const data = range ? all.slice(range[0], range[1] + 1) : all
    return resolve({ data, error: null })
  }
  return b
}
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: (name: string, args: unknown) => builder(name, 'rpc', args),
    from: (table: string) => builder(table, 'from'),
  }),
}))

import { loadDarContext } from '../dar-context'

const INPUT = { detachmentIds: ['d1', 'd2', 'd3'], periodStart: '2026-06-01', periodEnd: '2026-06-15' }

const session = (i: number, over: Record<string, unknown> = {}) => ({
  guard_id: `g${i}`, guard_name: `Guard ${i}`, work_date: '2026-06-02', detachment_id: 'd1',
  start_at: '2026-06-02T00:00:00Z', end_at: '2026-06-02T12:00:00Z', hours_rendered: '12.00', is_day_off: false,
  dar_claims: 1, dar_entry_id: `e${i}`, dar_detachment_id: 'd1', dar_drafts: 0, ...over,
})

beforeEach(() => {
  calls = []; failAtPage = {}; failTable = {}
  rpcRows = {
    dar_owned_dates: [
      { detachment_id: 'd1', work_date: '2026-06-02' },
      { detachment_id: 'd1', work_date: '2026-06-03' },
      { detachment_id: 'd2', work_date: '2026-06-03' },
    ],
    soundoff_sessions_for: [session(1)],
  }
  tableRows = {
    detachments: [
      { id: 'd1', dar_owns_hours_from: '2026-06-02' },
      { id: 'd2', dar_owns_hours_from: null },
    ],
    dtr_conflict_resolutions: [],
    employees: [],
  }
})

describe('loadDarContext', () => {
  it('asks dar_owned_dates once with ALL ids (RPC body, no .in()), ordered for stable paging', async () => {
    const r = await loadDarContext(INPUT)
    const owned = calls.filter((c) => c.target === 'dar_owned_dates')
    expect(owned).toHaveLength(1)
    expect(owned[0].args).toEqual({ p_detachment_ids: INPUT.detachmentIds, p_from: '2026-06-01', p_to: '2026-06-15' })
    expect(owned[0].ops.some(([m]) => m === 'in')).toBe(false)
    expect(owned[0].ops.filter(([m]) => m === 'order').map(([, a]) => a[0])).toEqual(['detachment_id', 'work_date'])
    expect(owned[0].ops.some(([m]) => m === 'range')).toBe(true)
    expect([...(r.ownedByDet.get('d1') ?? [])].sort()).toEqual(['2026-06-02', '2026-06-03'])
    expect([...(r.ownedByDet.get('d2') ?? [])]).toEqual(['2026-06-03'])
    expect(r.error).toBeNull()
  })

  it('requests sessions only for detachments with an owned date, ordered detachment_id, work_date, guard_id', async () => {
    await loadDarContext(INPUT)
    const s = calls.filter((c) => c.target === 'soundoff_sessions_for')
    expect(s.length).toBeGreaterThan(0)
    expect(s[0].args).toEqual({ p_detachment_ids: ['d1', 'd2'], p_from: '2026-06-01', p_to: '2026-06-15' })
    expect(s[0].ops.filter(([m]) => m === 'order').map(([, a]) => a[0])).toEqual(['detachment_id', 'work_date', 'guard_id'])
  })

  it('returns every one of 1,500 sessions across 2 pages exactly once', async () => {
    rpcRows.soundoff_sessions_for = Array.from({ length: 1500 }, (_, i) => session(i, { detachment_id: 'd1' }))
    const r = await loadDarContext(INPUT)
    const all = [...r.sessionsByDet.values()].flat()
    expect(all).toHaveLength(1500)
    expect(new Set(all.map((s) => s.guardId)).size).toBe(1500)
    expect(calls.filter((c) => c.target === 'soundoff_sessions_for')).toHaveLength(2)
  })

  it('a later-page error returns an error and EMPTY maps, never a partial picture', async () => {
    rpcRows.soundoff_sessions_for = Array.from({ length: 1500 }, (_, i) => session(i))
    failAtPage.soundoff_sessions_for = 1
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await loadDarContext(INPUT)
    spy.mockRestore()
    expect(r.error).toMatch(/Could not load/)
    expect(r.ownedByDet.size).toBe(0)
    expect(r.ownsFromByDet.size).toBe(0)
    expect(r.sessionsByDet.size).toBe(0)
    expect(r.resolutionsByKey.size).toBe(0)
  })

  it('a failed detachments read also yields the error + empty maps', async () => {
    failTable.detachments = 'nope'
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await loadDarContext(INPUT)
    spy.mockRestore()
    expect(r.error).not.toBeNull()
    expect(r.ownedByDet.size).toBe(0)
  })

  it('maps sessions: Number() hours, null-safe, dar_* fields, grouped by detachment', async () => {
    rpcRows.soundoff_sessions_for = [
      session(1),
      session(2, { hours_rendered: null, start_at: null, end_at: null, is_day_off: true, dar_claims: 0, dar_entry_id: null, dar_detachment_id: null, dar_drafts: 2, detachment_id: 'd2', guard_name: null }),
    ]
    const r = await loadDarContext(INPUT)
    expect(r.sessionsByDet.get('d1')).toEqual([{
      guardId: 'g1', guardName: 'Guard 1', workDate: '2026-06-02', detachmentId: 'd1',
      startAt: '2026-06-02T00:00:00Z', endAt: '2026-06-02T12:00:00Z', hours: 12, isDayOff: false,
      darClaims: 1, darEntryId: 'e1', darDetachmentId: 'd1', darDrafts: 0,
    }])
    expect(r.sessionsByDet.get('d2')).toEqual([{
      guardId: 'g2', guardName: null, workDate: '2026-06-02', detachmentId: 'd2',
      startAt: null, endAt: null, hours: null, isDayOff: true,
      darClaims: 0, darEntryId: null, darDetachmentId: null, darDrafts: 2,
    }])
  })

  it('keys resolutions by detachment|guard|date, so two sites never share a history', async () => {
    const res = (id: string, det: string, at: string) => ({
      id, detachment_id: det, guard_id: 'g1', work_date: '2026-06-02', choice: 'keep_dar', note: id, resolved_by: null, resolved_at: at,
      dar_snapshot: {}, soundoff_snapshot: {},
    })
    tableRows.dtr_conflict_resolutions = [res('rA', 'd1', '2026-06-04T02:00:00Z'), res('rB', 'd2', '2026-06-05T02:00:00Z')]
    const r = await loadDarContext(INPUT)
    expect(r.resolutionsByKey.get('d1|g1|2026-06-02')!.map((h) => h.note)).toEqual(['rA'])
    expect(r.resolutionsByKey.get('d2|g1|2026-06-02')!.map((h) => h.note)).toEqual(['rB'])
    expect(r.resolutionsByKey.has('g1|2026-06-02')).toBe(false)
  })

  it('groups resolutions newest-first by detachment|guard|date with resolver name and Number() hours', async () => {
    tableRows.dtr_conflict_resolutions = [
      { id: 'r2', detachment_id: 'd1', guard_id: 'g1', work_date: '2026-06-02', choice: 'use_soundoff', note: 'second', resolved_by: 'u1', resolved_at: '2026-06-05T02:00:00Z',
        dar_snapshot: { status: 'present', time_in: '2026-06-02T00:00:00Z', time_out: null, hours: '8.00' },
        soundoff_snapshot: { kind: 'day_off', start_at: null, end_at: null, hours: null } },
      { id: 'r1', detachment_id: 'd1', guard_id: 'g1', work_date: '2026-06-02', choice: 'keep_dar', note: null, resolved_by: 'u9', resolved_at: '2026-06-04T02:00:00Z',
        dar_snapshot: { status: 'present', time_in: null, time_out: null, hours: null },
        soundoff_snapshot: { kind: 'session', start_at: '2026-06-02T00:30:00Z', end_at: '2026-06-02T12:00:00Z', hours: '11.50' } },
    ]
    tableRows.employees = [{ user_id: 'u1', full_name: 'Ana SA' }]
    const r = await loadDarContext(INPUT)
    const hist = r.resolutionsByKey.get('d1|g1|2026-06-02')!
    expect(hist.map((h) => h.note)).toEqual(['second', null])
    expect(hist[0].resolvedByName).toBe('Ana SA')
    expect(hist[1].resolvedByName).toBeNull()
    expect(hist[0].dar.hours).toBe(8)
    expect(hist[0].soundoff.isDayOff).toBe(true)
    expect(hist[1].soundoff).toEqual({ startAt: '2026-06-02T00:30:00Z', endAt: '2026-06-02T12:00:00Z', isDayOff: false, hours: 11.5 })
    expect(hist[1].choice).toBe('keep_dar')
    const res = calls.find((c) => c.target === 'dtr_conflict_resolutions')!
    // newest first, then the unique `id` tiebreak so offset paging is stable
    expect(res.ops.filter(([m]) => m === 'order').map(([, a]) => a)).toEqual([
      ['resolved_at', { ascending: false }], ['id', { ascending: true }],
    ])
  })

  describe('wide scopes (100+ detachments)', () => {
    const many = Array.from({ length: 120 }, (_, i) => `d${String(i).padStart(3, '0')}`)
    beforeEach(() => {
      rpcRows.dar_owned_dates = many.map((d) => ({ detachment_id: d, work_date: '2026-06-02' }))
      rpcRows.soundoff_sessions_for = []
      tableRows.detachments = many.map((id, i) => ({ id, dar_owns_hours_from: i % 2 ? '2026-06-02' : null }))
    })

    it('chunks the detachments and resolutions .in() reads (no 100+ id filters) and returns every row once', async () => {
      tableRows.dtr_conflict_resolutions = many.map((d, i) => ({
        id: `r${i}`, detachment_id: d, guard_id: `g${i}`, work_date: '2026-06-02', choice: 'keep_dar', note: null,
        resolved_by: null, resolved_at: '2026-06-05T02:00:00Z',
        dar_snapshot: { status: 'present', time_in: null, time_out: null, hours: null },
        soundoff_snapshot: { kind: 'session', start_at: null, end_at: null, hours: null },
      }))
      const r = await loadDarContext({ ...INPUT, detachmentIds: many })
      for (const table of ['detachments', 'dtr_conflict_resolutions']) {
        const reads = calls.filter((c) => c.target === table)
        expect(reads.length).toBeGreaterThan(1)
        for (const c of reads) {
          const ins = c.ops.find(([m]) => m === 'in')![1] as [string, string[]]
          expect(ins[1].length).toBeLessThanOrEqual(50)
        }
      }
      expect(r.ownsFromByDet.size).toBe(120)
      expect(r.ownsFromByDet.get('d001')).toBe('2026-06-02')
      expect(r.ownsFromByDet.get('d000')).toBeNull()
      expect(r.resolutionsByKey.size).toBe(120)
      expect([...r.resolutionsByKey.values()].every((h) => h.length === 1)).toBe(true)
    })

    it('keeps one detachment|guard|date history newest-first however the rows arrive (ties: newest id first)', async () => {
      // A history is per site, so its rows all come from one chunk; the arrival order is still not trusted.
      const base = { guard_id: 'g1', work_date: '2026-06-02', choice: 'keep_dar', resolved_by: null,
        dar_snapshot: { status: 'present', time_in: null, time_out: null, hours: null },
        soundoff_snapshot: { kind: 'session', start_at: null, end_at: null, hours: null } }
      tableRows.dtr_conflict_resolutions = [
        { ...base, id: 'old', detachment_id: 'd000', note: 'older', resolved_at: '2026-06-04T00:00:00Z' },
        { ...base, id: 'new', detachment_id: 'd000', note: 'newer', resolved_at: '2026-06-06T00:00:00Z' },
        { ...base, id: 'tie-a', detachment_id: 'd000', note: 'tie-low-id', resolved_at: '2026-06-05T00:00:00Z' },
        { ...base, id: 'tie-b', detachment_id: 'd000', note: 'tie-high-id', resolved_at: '2026-06-05T00:00:00Z' },
      ]
      const r = await loadDarContext({ ...INPUT, detachmentIds: many })
      expect(r.resolutionsByKey.get('d000|g1|2026-06-02')!.map((h) => h.note)).toEqual(['newer', 'tie-high-id', 'tie-low-id', 'older'])
    })
  })

  it('a failed resolver-name lookup is logged, not silent, and does not drop the resolutions', async () => {
    tableRows.dtr_conflict_resolutions = [
      { id: 'r1', detachment_id: 'd1', guard_id: 'g1', work_date: '2026-06-02', choice: 'keep_dar', note: null, resolved_by: 'u1',
        resolved_at: '2026-06-04T02:00:00Z',
        dar_snapshot: { status: 'present', time_in: null, time_out: null, hours: null },
        soundoff_snapshot: { kind: 'session', start_at: null, end_at: null, hours: null } },
    ]
    failTable.employees = 'names down'
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await loadDarContext(INPUT)
    const logged = spy.mock.calls.some((c) => String(c[0]).includes('resolver names'))
    spy.mockRestore()
    expect(logged).toBe(true)
    expect(r.error).toBeNull()
    expect(r.resolutionsByKey.get('d1|g1|2026-06-02')).toHaveLength(1)
    expect(r.resolutionsByKey.get('d1|g1|2026-06-02')![0].resolvedByName).toBeNull()
  })

  it('no owned dates → no session, resolution, detachments or name calls', async () => {
    rpcRows.dar_owned_dates = []
    const r = await loadDarContext(INPUT)
    expect(calls.map((c) => c.target)).toEqual(['dar_owned_dates'])
    expect(r.ownedByDet.size).toBe(0)
    expect(r.error).toBeNull()
  })

  it('empty detachment list → no calls at all', async () => {
    const r = await loadDarContext({ ...INPUT, detachmentIds: [] })
    expect(calls).toHaveLength(0)
    expect(r.error).toBeNull()
  })

  it('ownsFromByDet comes from a detachments select of id, dar_owns_hours_from for the owned ids', async () => {
    const r = await loadDarContext(INPUT)
    const d = calls.find((c) => c.target === 'detachments')!
    expect(d.ops.find(([m]) => m === 'select')?.[1]).toEqual(['id, dar_owns_hours_from'])
    expect(d.ops.find(([m]) => m === 'in')?.[1]).toEqual(['id', ['d1', 'd2']])
    expect(r.ownsFromByDet.get('d1')).toBe('2026-06-02')
    expect(r.ownsFromByDet.get('d2')).toBeNull()
  })
})
