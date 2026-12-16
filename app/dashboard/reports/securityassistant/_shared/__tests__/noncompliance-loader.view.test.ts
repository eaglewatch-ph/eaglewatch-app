import { describe, it, expect, vi, beforeEach } from 'vitest'

// The thin loader: scope -> ONE view call (page 1 of each table) + earliest in parallel -> uncached actions for the page keys
// and the duty-warning keys -> mapped result. Every number comes from the database; the loader never builds rows itself.
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-06' }))
const lookupSevenDay = vi.hoisted(() => vi.fn(async (_keys: unknown) => ({ ok: true as const, data: [] as unknown[] })))
vi.mock('@/lib/seven-day/load', () => ({ lookupSevenDay }))
import { loadNonComplianceData } from '../noncompliance-loader'

const rawRow = (over: Record<string, unknown>) => ({
  category: 'attendance', kind: 'late_start', row_key: 'late_start:g1:2026-10-01', row_uid: 'inc:late_start:s1', guard_id: 'g1',
  guard_name: 'Guard One', guard_code: 'C1', detachment_id: 'd1', detachment_name: 'Store One', sa_id: 'sa1', sa_name: 'Ana SA',
  row_date: '2026-10-01', row_at: '2026-10-01T00:30:00Z', shift: 'DS', duty_streak_days: null, off_streak_days: null,
  streak_start_evidence: null, uir_id: null, uir_count: null, inspection_id: null, ...over,
})
const warning = {
  guard_id: 'g9', guard_name: 'Guard Nine', guard_code: 'C9', detachment_id: 'd1', detachment_name: 'Store One', sa_name: 'Ana SA',
  current_streak: 6, latest_work_date: '2026-10-05', shift: 'NS', streak_bounded: null, streak_start_evidence: null,
  action_key: 'warning:duty:g9:2026-10-05',
}
const VIEW = {
  totals: { attendance: 25, uir: 0, inspection: 0 },
  kind_counts: { attendance: { late_start: 25 }, uir: {}, inspection: {} },
  leaders: { attendance: { '*': { guard_count: 3, top: [] } }, uir: {}, inspection: {} },
  duty_warnings: [warning],
  pages: {
    attendance: { total: 25, rows: [rawRow({}), rawRow({ row_key: 'late_start:g2:2026-10-01', row_uid: 'inc:late_start:s2', guard_id: 'g2' })] },
    uir: { total: 0, rows: [] },
    inspection: { total: 0, rows: [] },
  },
}

type Result = { data?: unknown; error?: unknown }
let results: Record<string, Result | (() => Result)>
const calls: Array<[string, Record<string, unknown>]> = []
// Per-table table-read overrides (rows / error) and the filter calls made on each table, for the late-start coverage read.
let tableOverride: Record<string, Result>
let filterCalls: Array<[string, string, unknown[]]>
function stub() {
  return {
    from: (table: string) => {
      const o = tableOverride[table]
      const data = o?.data ?? (table === 'detachments' ? [
        { id: 'd1', name: 'Store One', clients: { id: 'c-mcdo' } },
        { id: 'd2', name: 'Store Two', clients: { id: 'c-mcdo' } },
      ] : [])
      const result = { data, error: o?.error ?? null }
      const chain: any = new Proxy({}, { get: (_, prop) => prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : (...args: unknown[]) => { filterCalls.push([table, String(prop), args]); return chain } })
      return chain
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.push([name, args])
      const r = results[name]
      const out = typeof r === 'function' ? r() : r
      return { data: out?.data ?? null, error: out?.error ?? null }
    },
  } as never
}

let n = 0
const base = () => ({
  userId: `viewer-${++n}`, isAdmin: true, isSA: false, clientName: 'McDonalds' as const, clientKind: 'mcdonalds' as const,
  viewerCanOpenInspection: true, periodStart: '2026-10-01', periodEnd: '2026-10-31',
})
const callsOf = (name: string) => calls.filter(([n2]) => n2 === name)

beforeEach(() => {
  calls.length = 0
  tableOverride = {}
  filterCalls = []
  results = {
    non_compliance_view: { data: VIEW },
    non_compliance_earliest: { data: '2025-03-04' },
    non_compliance_actions: { data: { 'late_start:g1:2026-10-01': [{ id: 'a1', action_type: 'reason', reason: 'bus broke', submitted_by_name: 'Ana SA', submitted_at: '2026-10-02T00:00:00Z' }], 'warning:duty:g9:2026-10-05': [{ id: 'a2', action_type: 'for_discipline', reason: null, submitted_by_name: null, submitted_at: '2026-10-05T00:00:00Z' }] } },
  }
})

describe('loadNonComplianceData — thin loader over non_compliance_view', () => {
  it('asks for page 1 (offset 0, limit 10, no kind) of all three tables in one call, the search, the guard filter and the scope', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...base(), detachmentFilter: 'd1', guardFilter: 'g1', search: '  cruz ' })
    const view = callsOf('non_compliance_view')
    expect(view).toHaveLength(1)
    expect(view[0][1]).toMatchObject({
      p_detachment_ids: ['d1'], p_period_start: '2026-10-01', p_period_end: '2026-10-31', p_client_kind: 'mcdonalds',
      p_guard_id: 'g1', p_search: 'cruz',
      p_pages: {
        attendance: { kind: null, offset: 0, limit: 10 },
        uir: { kind: null, offset: 0, limit: 10 },
        inspection: { kind: null, offset: 0, limit: 10 },
      },
    })
    expect(res.search).toBe('cruz')
    expect(res.summary.totals.attendance).toBe(25)
    expect(res.summary.kindCounts.attendance).toEqual({ late_start: 25 })
    expect(res.pages.attendance.total).toBe(25)
    expect(res.pages.attendance.rows.map((r) => r.rowUid)).toEqual(['inc:late_start:s1', 'inc:late_start:s2'])
    expect(res.loadError).toBeNull()
  })

  // Failure caught: only the paging action attached the 7th-day status, so the first render (page 1, what everyone sees) kept the old
  // approve / reason menu on a day the 7th-Day Duty tab owns.
  it('attaches the 7th-day status to page 1 seven_day rows (and fails closed when the lookup fails)', async () => {
    const sevenDay = rawRow({ kind: 'seven_day', row_key: 'seven_day:g3:2026-10-01', row_uid: 'streak:seven_day:g3', guard_id: 'g3', row_at: null, shift: null, duty_streak_days: 7 })
    results.non_compliance_view = { data: { ...VIEW, pages: { ...VIEW.pages, attendance: { total: 3, rows: [rawRow({}), sevenDay] } } } }
    lookupSevenDay.mockResolvedValueOnce({ ok: true, data: [{ guard_id: 'g3', work_date: '2026-10-01', duty_id: 'duty-3', status: 'approved', client_kind: 'mcdonalds', eligible: 'case' }] })
    const res = await loadNonComplianceData({ supabase: stub(), ...base() })
    expect(lookupSevenDay).toHaveBeenCalledWith([{ guardId: 'g3', workDate: '2026-10-01' }])
    const [late, seven] = res.pages.attendance.rows as Array<{ sevenDay?: unknown }>
    expect(late.sevenDay).toBeUndefined()
    expect(seven.sevenDay).toEqual({ state: 'case', dutyId: 'duty-3', status: 'approved' })

    lookupSevenDay.mockResolvedValueOnce({ error: 'x' } as never)
    const failed = await loadNonComplianceData({ supabase: stub(), ...base() })
    expect((failed.pages.attendance.rows[1] as { sevenDay?: unknown }).sevenDay).toEqual({ state: 'unavailable' })
  })

  it('the "All" start is the earliest over the client\'s WHOLE detachment set, not the store filter', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...base(), detachmentFilter: 'd1' })
    expect(callsOf('non_compliance_earliest')[0][1]).toMatchObject({ p_detachment_ids: ['d1', 'd2'], p_client_kind: 'mcdonalds' })
    expect(res.allStart).toBe('2025-03-04')
  })

  it('attaches fresh action histories to the page rows and the duty warnings (one uncached call per load)', async () => {
    const viewer = base()
    const res = await loadNonComplianceData({ supabase: stub(), ...viewer })
    const a = callsOf('non_compliance_actions')
    expect(a).toHaveLength(1)
    expect(a[0][1].p_keys).toEqual(['late_start:g1:2026-10-01', 'late_start:g2:2026-10-01', 'warning:duty:g9:2026-10-05'])
    expect(a[0][1].p_detachment_ids).toEqual(['d1', 'd2'])
    expect(res.pages.attendance.rows[0].actions?.[0]).toMatchObject({ id: 'a1', reason: 'bus broke' })
    expect(res.pages.attendance.rows[1].actions).toBeUndefined()
    expect(res.dutyWarnings).toEqual([{
      guardId: 'g9', guardName: 'Guard Nine', guardCode: 'C9', detachmentId: 'd1', detachmentName: 'Store One', saName: 'Ana SA',
      currentStreak: 6, latestWorkDate: '2026-10-05', shift: 'NS',
      actions: [expect.objectContaining({ id: 'a2', actionType: 'for_discipline', submittedByName: '(unknown)' })],
    }])
    // the view is cached 30 s for this viewer; the action histories never are
    await loadNonComplianceData({ supabase: stub(), ...viewer })
    expect(callsOf('non_compliance_view')).toHaveLength(1)
    expect(callsOf('non_compliance_actions')).toHaveLength(2)
  })

  it('a failed view is FATAL: zeros are not authoritative, nothing is cached, and the next load retries', async () => {
    const viewer = base()
    results.non_compliance_view = { error: { code: '57014', message: 'canceling statement due to statement timeout' } }
    const res = await loadNonComplianceData({ supabase: stub(), ...viewer })
    expect(res.loadError?.fatal).toBe(true)
    expect(res.loadError?.timedOut).toBe(true)
    expect(res.summary.totals).toEqual({ attendance: 0, uir: 0, inspection: 0 })
    expect(res.pages.attendance).toEqual({ total: 0, rows: [] })
    expect(callsOf('non_compliance_actions')).toHaveLength(0)
    results.non_compliance_view = { data: VIEW }
    const again = await loadNonComplianceData({ supabase: stub(), ...viewer })
    expect(again.loadError).toBeNull()
    expect(callsOf('non_compliance_view')).toHaveLength(2)
  })

  it('a failed actions read is non-fatal ("deviation notes"): the rows and counts stand', async () => {
    results.non_compliance_actions = { error: { message: 'boom' } }
    const res = await loadNonComplianceData({ supabase: stub(), ...base() })
    expect(res.loadError).toMatchObject({ fatal: false, sources: ['deviation notes'] })
    expect(res.pages.attendance.rows).toHaveLength(2)
    expect(res.summary.totals.attendance).toBe(25)
  })

  it('a failed earliest lookup is non-fatal: no All chip, everything else intact', async () => {
    results.non_compliance_earliest = { error: { message: 'boom' } }
    const res = await loadNonComplianceData({ supabase: stub(), ...base() })
    expect(res.allStart).toBeNull()
    expect(res.loadError).toMatchObject({ fatal: false })
    expect(res.pages.attendance.rows).toHaveLength(2)
  })

  it('summaryOnly (the SA home card): no pages, no earliest lookup, no action histories', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...base(), summaryOnly: true })
    expect(callsOf('non_compliance_view')[0][1].p_pages).toEqual({})
    expect(callsOf('non_compliance_earliest')).toHaveLength(0)
    expect(callsOf('non_compliance_actions')).toHaveLength(0)
    expect(res.summary.totals.attendance).toBe(25)
    expect(res.dutyWarnings).toHaveLength(1)
  })

  // The late-start note: v_dtr_noncompliance_incidents judges Late start only against a SAVED window, so the page says where it cannot.
  // The count itself is one scoped SQL function (proved in supabase/tests/non_compliance_view.test.sql); the loader only calls it.
  it('asks the database for the count with the whole scope and the period (one RPC, no table download) and passes the number through', async () => {
    results.late_start_unchecked_store_count = { data: 3 }
    const res = await loadNonComplianceData({ supabase: stub(), ...base() })
    const c = callsOf('late_start_unchecked_store_count')
    expect(c).toHaveLength(1)
    expect(c[0][1]).toEqual({ p_detachment_ids: ['d1', 'd2'], p_period_start: '2026-10-01', p_period_end: '2026-10-31' })
    expect(res.lateStartUncheckedStores).toBe(3)
    expect(filterCalls.filter(([t]) => t === 'guard_soundoffs')).toHaveLength(0)
  })

  it('is 0 when the database counts none', async () => {
    results.late_start_unchecked_store_count = { data: 0 }
    const res = await loadNonComplianceData({ supabase: stub(), ...base() })
    expect(res.lateStartUncheckedStores).toBe(0)
  })

  it('a failed count hides the note (null) instead of a wrong number, and raises no page error', async () => {
    results.late_start_unchecked_store_count = { error: { message: 'boom' } }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await loadNonComplianceData({ supabase: stub(), ...base() })
    spy.mockRestore()
    expect(res.lateStartUncheckedStores).toBeNull()
    expect(res.loadError).toBeNull()
    expect(res.pages.attendance.rows).toHaveLength(2)
  })

  it('summaryOnly (the SA home card) skips the coverage read', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...base(), summaryOnly: true })
    expect(res.lateStartUncheckedStores).toBeNull()
    expect(callsOf('late_start_unchecked_store_count')).toHaveLength(0)
  })
})
