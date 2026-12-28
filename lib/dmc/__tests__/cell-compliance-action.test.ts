import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// loadDtrCellCompliance is a 'use server' action: auth and scope helpers are mocked over a fake client, as for loadDtrCellSoundoffs
// (soundoff-summary-action.test.ts), so the gate, the scope refusal and the assembled payload can be exercised without a database.
type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  rpcRows: [] as Row[],
  countRows: [] as Row[],
  countError: null as { message: string } | null,
  /** v_uir_duty_day as each successive list read sees it (the last entry repeats); empty = h.tables every time. */
  listReads: [] as Row[][],
  fromTables: [] as string[],
  requireSectionView: vi.fn(),
  requireSupervisorOrAdmin: vi.fn(),
  getSaActionableDetachmentIds: vi.fn(),
  loadAnchors: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      h.fromTables.push(table)
      const listRead = table !== 'v_uir_duty_day' ? undefined : h.listReads.length > 1 ? h.listReads.shift() : h.listReads[0]
      let ids: string[] | null = null
      let idCol = 'id'
      let cap: number | null = null
      let wantCount = false
      let liveOnly = false
      const q: Record<string, unknown> = {}
      q.is = (col: string, v: unknown) => { if (col === 'deleted_at' && v === null) liveOnly = true; return q }
      for (const m of ['eq', 'not', 'gte', 'lte', 'order', 'range']) q[m] = () => q
      q.select = (_c?: string, o?: { count?: string }) => { wantCount = o?.count === 'exact'; return q }
      q.limit = (n: number) => { cap = n; return q }
      q.in = (col: string, v: string[]) => { if (col === 'id' || col === 'detachment_id') { ids = v; idCol = col } return q }
      const rows = () => {
        const all = (listRead ?? h.tables[table] ?? []).filter((r) => !liveOnly || r.deleted_at == null)
        return ids ? all.filter((r) => ids!.includes(r[idCol] as string)) : all
      }
      q.maybeSingle = () => Promise.resolve({ data: rows()[0] ?? null, error: null })
      q.then = (res: (v: { data: unknown[]; error: null; count?: number }) => unknown) =>
        res({ data: cap === null ? rows() : rows().slice(0, cap), error: null, ...(wantCount ? { count: rows().length } : {}) })
      return q
    },
    rpc: (fn: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['eq', 'order', 'range']) q[m] = () => q
      q.then = (res: (v: { data: unknown[] | null; error: unknown }) => unknown) => res(
        fn !== 'uir_guard_day_counts' ? { data: h.rpcRows, error: null }
          : h.countError ? { data: null, error: h.countError }
          : { data: h.countRows, error: null })
      return q
    },
  }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: h.requireSectionView }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: h.requireSupervisorOrAdmin }))
vi.mock('@/lib/dtr-scope', () => ({ getSaActionableDetachmentIds: h.getSaActionableDetachmentIds }))
vi.mock('@/lib/coverage-windows', () => ({ loadViewerCoverageWindows: vi.fn().mockResolvedValue({ ok: true, windows: [] }) }))
vi.mock('@/lib/dmc/load-soundoff-anchor-rows', () => ({ loadSoundoffAnchorRows: h.loadAnchors }))

import { loadDtrCellCompliance, type DtrCellComplianceInput } from '@/lib/dmc/cell-compliance-action'

const DET = '11111111-1111-4111-8111-111111111111'
const OTHER_DET = '22222222-2222-4222-8222-222222222222'
const GUARD = '33333333-3333-4333-8333-333333333333'
const DATE = '2026-10-05' // a Monday

const input = (over: Partial<DtrCellComplianceInput> = {}): DtrCellComplianceInput => ({ surface: 'reports-sa', detachmentId: DET, guardId: GUARD, date: DATE, ...over })
const detRow = (id: string): Row => ({
  id, status: 'operational', end_date: null, clients: { name: 'McDonalds' }, start_date: null, ds_count: 0, ns_count: 0,
  duty_ds_start: '07:00:00', duty_ds_end: '19:00:00', duty_ns_start: '19:00:00', duty_ns_end: '07:00:00', shift_cutoff_time: '07:00:00',
})
const idofRow: Row = { id: 'i1', detachment_id: DET, request_type: 'increase', post_type: 'permanent', start_date: '2026-01-01', end_date: null, hours_per_day: 12,
  ...Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].flatMap((d) => [[`${d}_ds_count`, 2], [`${d}_ns_count`, 1]])) }

const counted = (uir_count: number, duty_date = DATE): Row => ({ guard_id: GUARD, duty_date, uir_count })
const list = (...ids: string[]): Row[] => ids.map((uir_id) => ({ uir_id }))
const reports = (...ids: string[]): Row[] => ids.map((id) => ({ id, uir_ref: `UIR-${id}`, review_status: 'pending' }))

let errorSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  h.fromTables.length = 0
  h.tables = {
    detachments: [detRow(DET), detRow(OTHER_DET)],
    idof_entries: [idofRow],
    dtr_entries: [{ status: 'present', shift: 'DS', time_in: '07:30', time_out: '19:00', source: 'soundoff', edit_reason_code: null }],
    guard_soundoffs: [{ id: 's1', guard_id: GUARD, detachment_id: DET, type: 'start', submitted_at: '2026-10-05T07:32:00+08:00', shift: 'DS' }],
    v_uir_shortfall_daily: [{ uir_count: 1 }],
    v_uir_deviations: [{ kind: 'lacking' }],
    v_uir_duty_day: [{ uir_id: 'u1' }],
    guard_uirs: [{ id: 'u1', uir_ref: 'UIR-1', review_status: 'pending' }],
  }
  h.rpcRows = []
  h.countRows = [counted(1)]
  h.countError = null
  h.listReads = []
  h.loadAnchors.mockResolvedValue([{ id: 's1', guard_id: GUARD, type: 'start', submitted_at: '2026-10-05T07:32:00+08:00' }])
  h.requireSectionView.mockResolvedValue({ ok: true, access: { userId: 'u1', roles: ['sa'], isAdmin: false } })
  h.getSaActionableDetachmentIds.mockResolvedValue([DET])
  h.requireSupervisorOrAdmin.mockResolvedValue({ userId: 'u1', isAdmin: false, detachmentIds: [DET] })
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => errorSpy.mockRestore())

const READS = ['dtr_entries', 'idof_entries', 'guard_uirs', 'v_uir_shortfall_daily']

describe('loadDtrCellCompliance', () => {
  it('allows an in-scope store and assembles duty hours, manhours, the late flag and the UIR answer', async () => {
    const r = await loadDtrCellCompliance(input())
    expect(r).toHaveProperty('ok', true)
    if (!('ok' in r)) throw new Error('unreachable')
    expect(r.data.duty.manhoursText).toBe('2 DS × 12h + 1 NS × 12h = 36 manhours')
    expect(r.data.ownShift).toBe('DS')
    expect(r.data.violations.map((v) => v.text)).toEqual(['Late by 32 min (started 7:32 AM, store start 7:00 AM)'])
    expect(r.data.lateStartUnchecked).toBe(false)
    expect(r.data.uir).toEqual({ state: 'lacking', filed: 1, elsewhere: 0, uirs: [{ id: 'u1', ref: 'UIR-1', status: 'pending' }] })
  })

  // Issue 411: the second report was filed at another SA's site, so the viewer's own list holds only one.
  it('counts a UIR filed at another site: 2 filed / ok, one of them elsewhere, only the readable one linked', async () => {
    h.countRows = [counted(2)]
    const r = await loadDtrCellCompliance(input())
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.uir).toEqual({ state: 'ok', filed: 2, elsewhere: 1, uirs: [{ id: 'u1', ref: 'UIR-1', status: 'pending' }] })
  })

  // No row = the day is cancelled by a start the viewer cannot see, so it is not a duty day and nothing is lacking.
  it('a day the view counts but the function returns no row for reads "none owed" with the list\'s own count, never "lacking"', async () => {
    h.countRows = [counted(0, '2026-10-04')]
    h.rpcRows = [{ since: '-infinity' }]
    const r = await loadDtrCellCompliance(input())
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.uir).toMatchObject({ state: 'none_owed', filed: 1, elsewhere: 0 })
    expect(r.data.uir.uirs).toHaveLength(1)
  })

  it('a failed count read is the error result, never the viewer\'s own count shown as the total', async () => {
    h.countError = { message: 'boom' }
    expect(await loadDtrCellCompliance(input())).toEqual({ error: expect.stringContaining("Couldn't load") })
  })

  it('refuses a detachment outside the caller\'s scope and reads none of the cell data (a leak of another store\'s UIRs / hours)', async () => {
    const r = await loadDtrCellCompliance(input({ detachmentId: OTHER_DET }))
    expect(r).toEqual({ error: expect.stringContaining("don't have access") })
    expect(r).not.toHaveProperty('data')
    for (const t of READS) expect(h.fromTables).not.toContain(t)
  })

  it('refuses a caller whose section gate fails, and a malformed input before any gate', async () => {
    h.requireSectionView.mockResolvedValue({ ok: false, error: 'Not signed in' })
    expect(await loadDtrCellCompliance(input())).toEqual({ error: expect.stringContaining("don't have access") })
    const bad = await loadDtrCellCompliance(input({ guardId: 'nope' }))
    expect(bad).toEqual({ error: expect.stringContaining('not valid') })
    expect(h.fromTables).not.toContain('dtr_entries')
  })

  it('says "not required" when the day does not count and the store\'s client has UIRs off', async () => {
    h.tables.v_uir_shortfall_daily = []
    h.tables.v_uir_deviations = []
    h.tables.v_uir_duty_day = []
    h.rpcRows = [{ since: null }]
    const r = await loadDtrCellCompliance(input())
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.uir.state).toBe('not_required')
  })

  it('takes the UIR count and verdict from the count read, not the shortfall row: a stale shortfall row of 1 beside two linked UIRs reads "2 filed, ok", never "1 of 2 lacking"', async () => {
    h.tables.v_uir_shortfall_daily = [{ uir_count: 1 }]
    h.tables.v_uir_duty_day = [{ uir_id: 'u1' }, { uir_id: 'u2' }]
    h.tables.guard_uirs = [{ id: 'u1', uir_ref: 'UIR-1', review_status: 'pending' }, { id: 'u2', uir_ref: 'UIR-2', review_status: 'pending' }]
    h.countRows = [counted(2)]
    const r = await loadDtrCellCompliance(input())
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.uir.state).toBe('ok')
    expect(r.data.uir.filed).toBe(2)
    expect(r.data.uir.uirs).toHaveLength(2)
    expect(h.fromTables).not.toContain('v_uir_deviations')
  })

  it('counts every UIR filed on the duty day, not just the 50 it links: 60 filed read "60 filed", with the linked list kept under 100 ids', async () => {
    h.tables.v_uir_shortfall_daily = [{ uir_count: 60 }]
    h.tables.v_uir_duty_day = Array.from({ length: 60 }, (_, i) => ({ uir_id: `u${i}` }))
    h.tables.guard_uirs = Array.from({ length: 60 }, (_, i) => ({ id: `u${i}`, uir_ref: `UIR-${i}`, review_status: 'pending' }))
    h.countRows = [counted(60)]
    const r = await loadDtrCellCompliance(input())
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.uir.state).toBe('ok')
    expect(r.data.uir.filed).toBe(60)
    expect(r.data.uir.uirs).toHaveLength(50)
  })

  it('a UIR deleted after the first read still counts and links: count, verdict and links describe one moment, so 2 filed / ok with 2 links (never 2 filed beside 1 link)', async () => {
    h.tables.v_uir_shortfall_daily = [{ uir_count: 2 }]
    h.tables.v_uir_duty_day = [{ uir_id: 'u1' }, { uir_id: 'u2' }]
    h.countRows = [counted(2)]
    // u2 was soft-deleted after the duty-day reads: the details read must not filter deleted_at (the fake client drops it if it does).
    h.tables.guard_uirs = [
      { id: 'u1', uir_ref: 'UIR-1', review_status: 'pending', deleted_at: null },
      { id: 'u2', uir_ref: 'UIR-2', review_status: 'pending', deleted_at: '2026-10-05T10:00:00Z' },
    ]
    const r = await loadDtrCellCompliance(input())
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.uir.state).toBe('ok')
    expect(r.data.uir.filed).toBe(2)
    expect(r.data.uir.uirs.map((u) => u.id)).toEqual(['u1', 'u2'])
  })

  it('one report deleted and another filed between the list and the count: the newer list with its count, 2 filed / ok', async () => {
    h.listReads = [list('a', 'b'), list('b', 'c')]
    h.tables.guard_uirs = reports('a', 'b', 'c')
    h.countRows = [counted(2)]
    const r = await loadDtrCellCompliance(input())
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.uir).toMatchObject({ state: 'ok', filed: 2, elsewhere: 0 })
    expect(r.data.uir.uirs.map((u) => u.id)).toEqual(['b', 'c'])
  })

  it('one report deleted between the list and the count: the new list and its count, never 2 links beside "1 of 2"', async () => {
    h.listReads = [list('u1', 'u2'), list('u1')]
    h.tables.guard_uirs = reports('u1', 'u2')
    h.countRows = [counted(1)]
    const r = await loadDtrCellCompliance(input())
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.uir).toMatchObject({ state: 'lacking', filed: 1, elsewhere: 0 })
    expect(r.data.uir.uirs.map((u) => u.id)).toEqual(['u1'])
  })

  it('a same-site filing between the list and the count: 2 links, nothing reported as not listed', async () => {
    h.listReads = [list('u1'), list('u1', 'u2')]
    h.tables.guard_uirs = reports('u1', 'u2')
    h.countRows = [counted(2)]
    const r = await loadDtrCellCompliance(input())
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.uir).toMatchObject({ state: 'ok', filed: 2, elsewhere: 0 })
    expect(r.data.uir.uirs.map((u) => u.id)).toEqual(['u1', 'u2'])
  })

  it('a list that keeps changing around the count is the error result, never a count beside another moment\'s links', async () => {
    h.listReads = [list('u1'), list('u1', 'u2'), list('u1', 'u2', 'u3')]
    h.tables.guard_uirs = reports('u1', 'u2', 'u3')
    expect(await loadDtrCellCompliance(input())).toEqual({ error: expect.stringContaining("Couldn't load") })
  })

  it('a store with no saved shift times gets no Late flag and says so (a false Late judged against the 7 AM default)', async () => {
    h.tables.detachments = [{ ...detRow(DET), duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }, detRow(OTHER_DET)]
    const r = await loadDtrCellCompliance(input()) // the 07:32 Start would be 32 min late against the derived 7 AM window
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.violations.map((v) => v.kind)).not.toContain('late_start')
    expect(r.data.lateStartUnchecked).toBe(true)
  })

  it('does not judge a Start filed for the other shift against the entry\'s shift window (no "Late by 710 min")', async () => {
    h.tables.guard_soundoffs = [{ id: 's1', guard_id: GUARD, detachment_id: DET, type: 'start', submitted_at: '2026-10-05T18:50:00+08:00', shift: 'NS' }]
    h.loadAnchors.mockResolvedValue([{ id: 's1', guard_id: GUARD, type: 'start', submitted_at: '2026-10-05T18:50:00+08:00' }])
    const r = await loadDtrCellCompliance(input()) // the DTR entry says DS (7AM start)
    if (!('ok' in r)) throw new Error('expected ok')
    expect(r.data.violations.map((v) => v.kind)).not.toContain('late_start')
  })
})
