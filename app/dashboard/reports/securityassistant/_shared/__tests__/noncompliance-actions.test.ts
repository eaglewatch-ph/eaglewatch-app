import { describe, it, expect, vi, beforeEach } from 'vitest'

// The page + export server actions behind the Non-compliance tables. They must authorize like the two report pages, re-resolve
// the scope on the server (a client id is never trusted), and share the page's scope exactly.

let viewerRoles: string[] = []
let viewerId: string | null = 'u1'
let sectionOk = true
// false = the viewer has no employee row at all (a supervisor with no row is a legitimate empty scope)
let hasEmployeeRow = true

vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionView: vi.fn(async () =>
    sectionOk ? { ok: true, access: { isAdmin: false, roles: viewerRoles } } : { ok: false, error: 'nope' }),
}))
vi.mock('@/lib/auth', () => ({ getAuthUser: vi.fn(async () => (viewerId ? { id: viewerId } : null)) }))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: vi.fn(async () => viewerRoles) }))
const getHeadClientIds = vi.hoisted(() => vi.fn(async (): Promise<string[]> => ['c-mcdo']))
vi.mock('@/lib/sa-scope/head', () => ({ getHeadClientIds }))
const addBreadcrumb = vi.hoisted(() => vi.fn())
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb }))

const rpc = vi.fn()
const SA_ME = { id: 'e-sa', user_id: 'u1', linked_user_ids: [] as string[], employee_type: 'sa' }
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    rpc: (...a: unknown[]) => rpc(...a),
    from: (table: string) => {
      const eq: Array<[string, unknown]> = []
      let orExpr = ''
      let rows: Array<Record<string, unknown>> = table === 'detachments' ? [
        { id: 'd1', name: 'Store One', clients: { id: 'c-mcdo' } },
        { id: 'd2', name: 'Store Two', clients: { id: 'c-mcdo' } },
        { id: 'd3', name: 'Store Three', clients: { id: 'c-mcdo' } },
      ] : table === 'detachment_supervisors' ? [
        { detachment_id: 'd1', employee_id: 'e-sa', employees: { id: 'e-sa', full_name: 'Me', employee_type: 'sa' } },
        { detachment_id: 'd2', employee_id: 'e-other', employees: { id: 'e-other', full_name: 'Other SA', employee_type: 'sa' } },
        { detachment_id: 'd3', employee_id: 'e-other', employees: { id: 'e-other', full_name: 'Other SA', employee_type: 'sa' } },
      ] : []
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const chain: any = new Proxy({}, {
        get: (_, prop) => {
          if (table === 'employees' && prop === 'or') return (e: string) => { orExpr = e; return chain }
          if (table === 'employees' && prop === 'eq') return (c: string, v: unknown) => { eq.push([c, v]); return chain }
          if (table === 'employees' && prop === 'then') {
            return (res: (v: unknown) => unknown) => {
              const login = /user_id\.eq\.([^,]+)/.exec(orExpr)?.[1] ?? ''
              const found = (hasEmployeeRow ? [SA_ME] : []).filter((e) => e.user_id === login || e.linked_user_ids.includes(login))
              return res({ data: found.map((e) => ({ id: e.id, user_id: e.user_id })), error: null })
            }
          }
          // The supervisor's own-stores read filters detachment_supervisors by employee_id.
          if (table === 'detachment_supervisors' && prop === 'eq') {
            return (c: string, v: unknown) => { if (c === 'employee_id') rows = rows.filter((r) => r.employee_id === v); return chain }
          }
          if (prop === 'then') return (res: (v: unknown) => unknown) => res({ data: rows, error: null })
          return () => chain
        },
      })
      return chain
    },
  })),
}))

import { loadNonCompliancePage, exportNonComplianceBatch } from '../noncompliance-actions'
import { resolveNonComplianceScope } from '../noncompliance-scope'

let n = 0
/** A distinct period per call: the view cache is module-level and keyed by every argument. */
function input(over: Record<string, unknown> = {}) {
  n += 1
  return {
    clientKind: 'mcdonalds' as const,
    periodStart: `2026-01-${String((n % 27) + 1).padStart(2, '0')}`,
    periodEnd: `2026-0${(n % 8) + 2}-28`,
    category: 'attendance' as const,
    kind: null as string | null,
    offset: 0,
    limit: 10,
    ...over,
  }
}

const rawRow = (over: Record<string, unknown> = {}) => ({
  category: 'attendance', kind: 'late_start', row_key: 'late_start:g1:2026-03-02', row_uid: 'inc:late_start:s1',
  guard_id: 'g1', guard_name: 'Cruz, Juan', guard_code: 'G-001', detachment_id: 'd1', detachment_name: 'Store One',
  sa_id: 'e-sa', sa_name: 'Me', row_date: '2026-03-02', row_at: '2026-03-01T23:30:00+00:00', shift: 'DS',
  duty_streak_days: null, off_streak_days: null, streak_start_evidence: null, uir_id: null, uir_count: null, inspection_id: null,
  ...over,
})
const viewWith = (rows: unknown[], total = rows.length) => ({
  totals: { attendance: total, uir: 0, inspection: 0 }, kind_counts: {}, leaders: {}, duty_warnings: [],
  pages: { attendance: { total, rows } },
})

type Call = [string, Record<string, unknown>]
const callsOf = (fn: string): Call[] => rpc.mock.calls.filter((c) => c[0] === fn) as Call[]

beforeEach(() => {
  viewerRoles = ['sa']
  viewerId = 'u1'
  sectionOk = true
  hasEmployeeRow = true
  rpc.mockReset()
  addBreadcrumb.mockReset()
  getHeadClientIds.mockReset()
  getHeadClientIds.mockResolvedValue([]) // default: head of nothing
  rpc.mockImplementation(async (fn: string) =>
    fn === 'non_compliance_view' ? { data: viewWith([rawRow()]), error: null }
    : fn === 'non_compliance_actions' ? { data: {}, error: null }
    : { data: null, error: null })
})

describe('authorization (denials throw — h13)', () => {
  it('a failed section gate throws and reads nothing', async () => {
    sectionOk = false
    await expect(loadNonCompliancePage(input())).rejects.toThrow(/Forbidden/)
    await expect(exportNonComplianceBatch({ ...input(), after: null })).rejects.toThrow(/Forbidden/)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('a plain guard (neither admin tier, supervisor nor SA) throws', async () => {
    viewerRoles = ['guard']
    await expect(loadNonCompliancePage(input())).rejects.toThrow(/Forbidden/)
    await expect(exportNonComplianceBatch({ ...input(), after: null })).rejects.toThrow(/Forbidden/)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('no signed-in user throws', async () => {
    viewerId = null
    await expect(loadNonCompliancePage(input())).rejects.toThrow(/Forbidden/)
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('scope is re-resolved server-side', () => {
  it('an SA cannot widen to another SA via saFilter: still only their own store', async () => {
    const res = await loadNonCompliancePage({ ...input(), saFilter: 'e-other' })
    expect('ok' in res && res.ok).toBe(true)
    expect(callsOf('non_compliance_view')[0][1].p_detachment_ids).toEqual(['d1'])
  })
  it('an SA cannot reach a foreign detachment: empty scope = empty page, no view call', async () => {
    const res = await loadNonCompliancePage({ ...input(), detachmentFilter: 'd2' })
    expect(res).toEqual({ ok: true, data: { total: 0, rows: [] } })
    expect(callsOf('non_compliance_view')).toHaveLength(0)
  })
  it('an admin may filter by SA, and by store inside it', async () => {
    viewerRoles = ['super_admin']
    await loadNonCompliancePage({ ...input(), saFilter: 'e-other' })
    expect(callsOf('non_compliance_view')[0][1].p_detachment_ids).toEqual(['d2', 'd3'])
    await loadNonCompliancePage({ ...input(), saFilter: 'e-other', detachmentFilter: 'd3' })
    expect(callsOf('non_compliance_view')[1][1].p_detachment_ids).toEqual(['d3'])
  })
  // R1-F2: a head SA of the client keeps the whole client (the DB scope viewer_scope_detachment_ids includes head-client
  // detachments), exactly as the manhour-deviation pages do; the page and the actions share one scope.
  it('a head SA of the client (who also holds supervisor) gets the whole client on the page action AND the export', async () => {
    viewerRoles = ['guard', 'supervisor', 'sa']
    getHeadClientIds.mockResolvedValue(['c-mcdo'])
    const pageScope = await resolveNonComplianceScope({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      supabase: (await (await import('@/lib/supabase/server')).createClient()) as any,
      userId: 'u1', isAdmin: false, isSA: true, clientName: 'McDonalds', headClientIds: ['c-mcdo'],
    })
    await loadNonCompliancePage(input())
    await exportNonComplianceBatch({ ...input(), after: null })
    expect(pageScope.scopeDetachmentIds).toEqual(['d1', 'd2', 'd3'])
    expect(callsOf('non_compliance_view').map((c) => c[1].p_detachment_ids)).toEqual([['d1', 'd2', 'd3'], ['d1', 'd2', 'd3']])
  })
  it('a head SA of ANOTHER client keeps only their own stores here', async () => {
    viewerRoles = ['guard', 'supervisor', 'sa']
    getHeadClientIds.mockResolvedValue(['c-other'])
    await loadNonCompliancePage(input())
    await exportNonComplianceBatch({ ...input(), after: null })
    expect(callsOf('non_compliance_view').map((c) => c[1].p_detachment_ids)).toEqual([['d1'], ['d1']])
  })
  it('a pure supervisor (no SA role) is scoped to their own stores and never reads head clients', async () => {
    viewerRoles = ['guard', 'supervisor']
    await loadNonCompliancePage(input())
    await exportNonComplianceBatch({ ...input(), after: null })
    expect(callsOf('non_compliance_view').map((c) => c[1].p_detachment_ids)).toEqual([['d1'], ['d1']])
    expect(getHeadClientIds).not.toHaveBeenCalled()
  })
  it('a failed head lookup (no head clients) falls back to own stores, never the whole client', async () => {
    viewerRoles = ['guard', 'supervisor', 'sa']
    getHeadClientIds.mockResolvedValue([])
    await loadNonCompliancePage(input())
    expect(callsOf('non_compliance_view')[0][1].p_detachment_ids).toEqual(['d1'])
  })
  it('a head lookup failure for a viewer with no employee row is an empty page, not the whole client', async () => {
    viewerRoles = ['guard', 'supervisor']
    hasEmployeeRow = false
    getHeadClientIds.mockResolvedValue([])
    const res = await loadNonCompliancePage(input())
    expect(res).toEqual({ ok: true, data: { total: 0, rows: [] } })
    expect(callsOf('non_compliance_view')).toHaveLength(0)
  })
  it('an admin-tier viewer does not need the head lookup', async () => {
    viewerRoles = ['super_admin']
    await loadNonCompliancePage(input())
    expect(callsOf('non_compliance_view')[0][1].p_detachment_ids).toEqual(['d1', 'd2', 'd3'])
    expect(getHeadClientIds).not.toHaveBeenCalled()
  })
  it('passes the planet-sports client kind through to the view', async () => {
    await loadNonCompliancePage({ ...input(), clientKind: 'planet-sports' })
    expect(callsOf('non_compliance_view')[0][1].p_client_kind).toBe('planet-sports')
  })
})

describe('validation', () => {
  it.each([
    ['not a date', { periodStart: 'last week' }],
    ['impossible day', { periodStart: '2026-02-30' }],
    ['start after end', { periodStart: '2026-05-02', periodEnd: '2026-05-01' }],
    ['unknown category', { category: 'payroll' }],
    ['unknown kind for the category', { kind: 'haircut' }],
    ['unknown client kind', { clientKind: 'jollibee' }],
    ['guard filter that is not a uuid', { guardFilter: "x'; drop" }],
  ])('%s → error, nothing read', async (_label, over) => {
    const res = await loadNonCompliancePage({ ...input(), ...over } as never)
    expect(res).toEqual({ error: expect.any(String) })
    const exp = await exportNonComplianceBatch({ ...input(), ...over, after: null } as never)
    expect(exp).toEqual({ error: expect.any(String) })
    expect(rpc).not.toHaveBeenCalled()
  })

  // Inherited Object.prototype keys must not pass the category check (R7-F1): they used to throw out of the action.
  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])('inherited category %s → error, nothing read', async (category) => {
    for (const kind of [null, 'late_start']) {
      const over = { category, kind }
      await expect(loadNonCompliancePage({ ...input(), ...over } as never)).resolves.toEqual({ error: expect.any(String) })
      await expect(exportNonComplianceBatch({ ...input(), ...over, after: null } as never)).resolves.toEqual({ error: expect.any(String) })
    }
    expect(rpc).not.toHaveBeenCalled()
  })

  it('accepts an "All" sized range (years) and a valid kind pill', async () => {
    const res = await loadNonCompliancePage({ ...input(), periodStart: '2019-01-01', periodEnd: '2026-11-06', kind: 'late_start' })
    expect('ok' in res && res.ok).toBe(true)
  })

  it('clamps the page limit to 1..250 and the offset to >= 0', async () => {
    await loadNonCompliancePage({ ...input(), limit: 99999, offset: -4 })
    await loadNonCompliancePage({ ...input(), limit: 0 })
    await loadNonCompliancePage({ ...input(), limit: Number.NaN })
    const pages = callsOf('non_compliance_view').map((c) => (c[1].p_pages as Record<string, { limit: number; offset: number }>).attendance)
    expect(pages.map((p) => p.limit)).toEqual([250, 1, 10])
    expect(pages[0].offset).toBe(0)
  })
})

describe('loadNonCompliancePage', () => {
  it('maps the rows and attaches FRESH (uncached) actions on every call', async () => {
    const i = input()
    rpc.mockImplementation(async (fn: string) =>
      fn === 'non_compliance_view' ? { data: viewWith([rawRow()], 41), error: null }
      : { data: { 'late_start:g1:2026-03-02': [{ id: 'a1', action_type: 'reason', reason: 'bus', submitted_by_name: 'Admin', submitted_at: 't' }] }, error: null })
    const first = await loadNonCompliancePage(i)
    expect(first).toMatchObject({ ok: true, data: { total: 41 } })
    const rows = (first as { data: { rows: Array<{ id: string; actions?: Array<{ id: string }>; time: string | null; href?: string }> } }).data.rows
    expect(rows[0]).toMatchObject({ id: 'late_start:g1:2026-03-02', time: '07:30', href: '/dashboard/employees/g1/consecutive-duty?around=2026-03-02' })
    expect(rows[0].actions?.map((a) => a.id)).toEqual(['a1'])

    // second identical call: the view is cached (one RPC) but the actions are read again
    rpc.mockImplementation(async (fn: string) =>
      fn === 'non_compliance_view' ? { data: viewWith([rawRow()], 41), error: null }
      : { data: { 'late_start:g1:2026-03-02': [{ id: 'a2', action_type: 'approved', reason: null, submitted_by_name: 'Admin', submitted_at: 't' }] }, error: null })
    const second = await loadNonCompliancePage(i)
    expect((second as { data: { rows: Array<{ actions?: Array<{ id: string }> }> } }).data.rows[0].actions?.map((a) => a.id)).toEqual(['a2'])
    expect(callsOf('non_compliance_view')).toHaveLength(1)
    expect(callsOf('non_compliance_actions')).toHaveLength(2)
    expect(callsOf('non_compliance_actions')[0][1].p_detachment_ids).toEqual(['d1'])
  })

  it('inspection rows link only for viewers who may open inspections', async () => {
    const insp = rawRow({
      category: 'inspection', kind: 'haircut', row_key: 'insp-haircut:i1', row_uid: 'insp:haircut:i1', inspection_id: 'i1', shift: null,
    })
    rpc.mockImplementation(async (fn: string) =>
      fn === 'non_compliance_view' ? { data: { ...viewWith([]), pages: { inspection: { total: 1, rows: [insp] } } }, error: null }
      : { data: {}, error: null })
    const hrefFor = async (roles: string[]) => {
      viewerRoles = roles
      const res = await loadNonCompliancePage({ ...input(), category: 'inspection' })
      return (res as { data: { rows: Array<{ href?: string }> } }).data.rows[0].href
    }
    expect(await hrefFor(['sa'])).toBe('/dashboard/reports/securityassistant/mcdonalds/inspection/i1')
    expect(await hrefFor(['supervisor'])).toBeUndefined()
  })

  it('a failed view is a fixed retry sentence (never the exception text), with a breadcrumb, and is not cached', async () => {
    const i = input()
    rpc.mockImplementation(async (fn: string) =>
      fn === 'non_compliance_view' ? { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout SECRET' } }
      : { data: {}, error: null })
    const res = await loadNonCompliancePage(i)
    expect(res).toEqual({ error: expect.any(String) })
    expect(JSON.stringify(res)).not.toMatch(/SECRET|statement timeout|57014/)
    expect(addBreadcrumb).toHaveBeenCalledWith(expect.objectContaining({ category: 'action.rejected' }))
    await loadNonCompliancePage(i)
    expect(callsOf('non_compliance_view')).toHaveLength(2)
  })

  it('a thrown RPC is the same fixed sentence', async () => {
    rpc.mockImplementation(async () => { throw new Error('connection reset SECRET') })
    const res = await loadNonCompliancePage(input())
    expect(res).toEqual({ error: expect.any(String) })
    expect(JSON.stringify(res)).not.toMatch(/SECRET/)
  })

  it('a failed actions read is non-fatal: rows still come back, flagged', async () => {
    rpc.mockImplementation(async (fn: string) =>
      fn === 'non_compliance_view' ? { data: viewWith([rawRow()]), error: null } : { data: null, error: { message: 'x' } })
    const res = await loadNonCompliancePage(input())
    expect(res).toMatchObject({ ok: true, data: { total: 1, actionsUnavailable: true } })
  })
})

describe('loadNonCompliancePage — 7th-day duty rows', () => {
  const sd = (g: string) => rawRow({
    kind: 'seven_day', row_key: `seven_day:${g}:2026-03-02`, row_uid: `streak:seven_day:${g}`, guard_id: g, guard_name: `Guard ${g}`,
    row_at: null, shift: null, duty_streak_days: 7,
  })
  const lookupRow = (g: string, eligible: string, over: Record<string, unknown> = {}) => (
    { guard_id: g, work_date: '2026-03-02', duty_id: null, status: null, client_kind: 'mcdonalds', eligible, ...over })
  type Out = { sevenDay?: { state: string; dutyId?: string; status?: string } }
  const rowsOf = (res: unknown) => (res as { data: { rows: Out[] } }).data.rows

  function answer(lookup: (keys: unknown) => { data: unknown; error: unknown }, viewRows: unknown[]) {
    rpc.mockImplementation(async (fn: string, args: Record<string, unknown>) =>
      fn === 'non_compliance_view' ? { data: viewWith(viewRows, 40), error: null }
      : fn === 'seven_day_lookup' ? lookup(args.p_keys)
      : fn === 'non_compliance_actions' ? { data: {}, error: null }
      : { data: null, error: null })
  }

  // Failure caught: page 2+ comes back through this action, so a row left unattached there would show the old approve / reason menu
  // on a day the 7th-Day Duty tab now owns (the same day decided twice).
  it('page 2 (offset 10) rows are attached too: each eligible value maps to its state, and only seven_day rows are looked up', async () => {
    answer(() => ({
      data: [
        lookupRow('g1', 'case', { duty_id: 'duty-1', status: 'for_approval' }),
        lookupRow('g2', 'pre_floor'),
        lookupRow('g3', 'awaiting_sync'),
        lookupRow('g4', 'inactive'),
      ],
      error: null,
    }), [sd('g1'), sd('g2'), sd('g3'), sd('g4'), rawRow()])
    const res = await loadNonCompliancePage(input({ offset: 10 }))
    const rows = rowsOf(res)
    expect(rows[0].sevenDay).toEqual({ state: 'case', dutyId: 'duty-1', status: 'for_approval' })
    expect(rows[1].sevenDay).toBeUndefined() // pre_floor: legacy menu
    expect(rows[2].sevenDay).toEqual({ state: 'queued' })
    expect(rows[3].sevenDay).toBeUndefined() // inactive: legacy menu
    expect(rows[4].sevenDay).toBeUndefined() // a late_start row is never looked up
    const keys = callsOf('seven_day_lookup')[0][1].p_keys as Array<{ guard_id: string }>
    expect(keys.map((k) => k.guard_id)).toEqual(['g1', 'g2', 'g3', 'g4'])
  })

  // Failure caught: a lookup error read as "no case" would hand back the legacy menu for a day the database may already own.
  it('a failed lookup marks every seven_day row unavailable (no menu), a failed read never reads as "no case"', async () => {
    answer(() => ({ data: null, error: { code: '57014' } }), [sd('g1'), sd('g2')])
    const res = await loadNonCompliancePage(input())
    expect(rowsOf(res).map((r) => r.sevenDay)).toEqual([{ state: 'unavailable' }, { state: 'unavailable' }])
  })

  it('an answer that does not cover a row fails closed for that row only', async () => {
    answer(() => ({ data: [lookupRow('g1', 'pre_floor')], error: null }), [sd('g1'), sd('g2')])
    const rows = rowsOf(await loadNonCompliancePage(input()))
    expect(rows[0].sevenDay).toBeUndefined()
    expect(rows[1].sevenDay).toEqual({ state: 'unavailable' })
  })

  it('a page with no seven_day row makes no lookup call', async () => {
    await loadNonCompliancePage(input())
    expect(callsOf('seven_day_lookup')).toHaveLength(0)
  })
})

describe('exportNonComplianceBatch', () => {
  const cursor = { row_date: '2026-03-02', row_at: '2026-03-01T23:30:00+00:00', row_uid: 'inc:late_start:s1' }

  it('passes the keyset cursor through with limit 5000, uncached, no actions; short batch = no next', async () => {
    const res = await exportNonComplianceBatch({ ...input(), kind: 'late_start', after: cursor })
    const sent = callsOf('non_compliance_view')[0][1].p_pages as Record<string, unknown>
    expect(sent.attendance).toEqual({ kind: 'late_start', offset: 0, limit: 5000, after: cursor })
    expect(callsOf('non_compliance_actions')).toHaveLength(0)
    expect(res).toMatchObject({ ok: true, data: { next: null } })
    const rows = (res as { data: { rows: Array<Record<string, unknown>> } }).data.rows
    expect(rows[0]).toEqual({
      date: '2026-03-02', time: '07:30', shift: 'DS', kind: 'late_start', guardName: 'Cruz, Juan', guardCode: 'G-001',
      detachmentName: 'Store One', saName: 'Me', detail: 'View',
      // Only UIR "lacking" rows carry a reason label ("No UIR" / "1 of 2 UIRs"); other kinds export null.
      badgeLabel: null,
    })
  })

  it('a full batch returns the last row as the next cursor; a first batch sends no cursor', async () => {
    const full = Array.from({ length: 5000 }, (_, k) =>
      rawRow({ row_uid: `inc:late_start:s${k}`, row_at: k === 4999 ? null : '2026-03-01T23:30:00+00:00', row_date: '2026-03-02' }))
    rpc.mockImplementation(async () => ({ data: viewWith(full, 12000), error: null }))
    const i = input()
    const res = await exportNonComplianceBatch({ ...i, after: null })
    expect((res as { data: { next: unknown } }).data.next).toEqual({ row_date: '2026-03-02', row_at: null, row_uid: 'inc:late_start:s4999' })
    expect((callsOf('non_compliance_view')[0][1].p_pages as Record<string, { after?: unknown }>).attendance.after).toBeUndefined()
    // export batches are not written to the cache
    await exportNonComplianceBatch({ ...i, after: null })
    expect(callsOf('non_compliance_view')).toHaveLength(2)
  })

  it('rejects a malformed cursor', async () => {
    const res = await exportNonComplianceBatch({ ...input(), after: { row_date: 'x', row_at: null, row_uid: 'u' } })
    expect(res).toEqual({ error: expect.any(String) })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a failed batch is the fixed retry sentence with a breadcrumb', async () => {
    rpc.mockImplementation(async () => ({ data: null, error: { message: 'SECRET' } }))
    const res = await exportNonComplianceBatch({ ...input(), after: null })
    expect(res).toEqual({ error: expect.any(String) })
    expect(JSON.stringify(res)).not.toMatch(/SECRET/)
    expect(addBreadcrumb).toHaveBeenCalledWith(expect.objectContaining({ category: 'action.rejected' }))
  })
})
