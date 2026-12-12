import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  AUTO_CLOSE_GRACE_DAYS,
  AUTO_CLOSE_HOLD_ORDER,
  classifyEndedStores,
  holdReasonText,
  loadEndedStores,
  type AutoCloseHoldKey,
  type EndedStoreInput,
} from '../auto-close'

const TODAY = '2026-11-10'

function input(over: Partial<EndedStoreInput> = {}): EndedStoreInput {
  return {
    id: 's1',
    name: 'Store One',
    status: 'operational',
    isMainOffice: false,
    startDate: '2025-01-01',
    batchId: 'b1',
    lastEnd: '2026-10-25',
    hasLiveSubs: false,
    postedGuardCount: 0,
    onLoanCount: 0,
    onLoanLegacyCount: 0,
    disputedCount: 0,
    incomingCount: 0,
    keepOpenRequested: false,
    keepOpenBy: null,
    keepOpenOn: null,
    reactivatedOn: null,
    createdOn: null,
    ...over,
  }
}

describe('classifyEndedStores', () => {
  it('closes a store with no hold and carries id/name/lastEnd/status', () => {
    const r = classifyEndedStores([input()], TODAY)
    expect(r.held).toEqual([])
    expect(r.close).toEqual([{ id: 's1', name: 'Store One', lastEnd: '2026-10-25', status: 'operational' }])
  })

  it('grace boundary: today-3 closes, today-2 holds, today-1 holds', () => {
    expect(classifyEndedStores([input({ lastEnd: '2026-11-07' })], TODAY).close).toHaveLength(1)
    const two = classifyEndedStores([input({ lastEnd: '2026-11-08' })], TODAY)
    expect(two.close).toEqual([])
    expect(two.held[0].reason).toBe('grace')
    expect(classifyEndedStores([input({ lastEnd: '2026-11-09' })], TODAY).held[0].reason).toBe('grace')
    expect(AUTO_CLOSE_GRACE_DAYS).toBe(3)
  })

  // one case per hold; each is the ONLY thing wrong with an otherwise closable store
  const cases: Array<[AutoCloseHoldKey, Partial<EndedStoreInput>]> = [
    ['grace', { lastEnd: '2026-11-08' }],
    ['keep_open_requested', { keepOpenRequested: true }],
    ['main_office', { isMainOffice: true }],
    ['live_subs', { hasLiveSubs: true }],
    ['guards_posted', { postedGuardCount: 3 }],
    ['guard_on_loan', { onLoanCount: 1 }],
    ['movement_disputed', { disputedCount: 1 }],
    ['incoming', { incomingCount: 1 }],
    ['reactivated_after', { reactivatedOn: '2026-10-26' }],
    ['created_after', { createdOn: '2026-10-26' }],
    ['starts_after', { startDate: '2026-10-26' }],
  ]
  it.each(cases)('holds with %s', (key, over) => {
    const r = classifyEndedStores([input(over)], TODAY)
    expect(r.close).toEqual([])
    expect(r.held).toHaveLength(1)
    expect(r.held[0]).toMatchObject({ id: 's1', name: 'Store One', lastEnd: over.lastEnd ?? '2026-10-25', reason: key })
  })

  it('covers every hold key in the declared order', () => {
    expect(cases.map(([k]) => k)).toEqual([...AUTO_CLOSE_HOLD_ORDER])
  })

  it('reactivated_after / created_after are strict: a row ON lastEnd (or before) does not hold', () => {
    for (const key of ['reactivatedOn', 'createdOn'] as const) {
      expect(classifyEndedStores([input({ [key]: '2026-10-25' })], TODAY).close).toHaveLength(1)
      expect(classifyEndedStores([input({ [key]: '2026-01-01' })], TODAY).close).toHaveLength(1)
    }
  })

  it('starts_after is strict: start date equal to lastEnd does not hold; null start date does not hold', () => {
    expect(classifyEndedStores([input({ startDate: '2026-10-25' })], TODAY).close).toHaveLength(1)
    expect(classifyEndedStores([input({ startDate: null })], TODAY).close).toHaveLength(1)
  })

  it('first matching hold wins, in the table order', () => {
    const everything = input({
      lastEnd: '2026-11-08', keepOpenRequested: true, isMainOffice: true, hasLiveSubs: true, postedGuardCount: 2, onLoanCount: 1, disputedCount: 1, incomingCount: 1,
      reactivatedOn: '2026-11-09', createdOn: '2026-11-09', startDate: '2026-11-09',
    })
    // peel the holds off one at a time: the next key in order must surface
    const peeled: Array<Partial<EndedStoreInput>> = [
      { lastEnd: '2026-10-25' }, { keepOpenRequested: false }, { isMainOffice: false }, { hasLiveSubs: false }, { postedGuardCount: 0 },
      { onLoanCount: 0 }, { disputedCount: 0 }, { incomingCount: 0 }, { reactivatedOn: null }, { createdOn: null }, { startDate: null },
    ]
    // reactivatedOn/createdOn/startDate (11-09) must be re-evaluated against the new lastEnd, so set lastEnd first
    let cur = everything
    const seen: string[] = []
    for (const p of peeled) {
      seen.push(classifyEndedStores([cur], TODAY).held[0].reason)
      cur = { ...cur, ...p }
    }
    const last = classifyEndedStores([cur], TODAY)
    expect(last.held).toEqual([]) // nothing left to hold it: it closes
    expect(seen).toEqual(['grace', 'keep_open_requested', 'main_office', 'live_subs', 'guards_posted', 'guard_on_loan', 'movement_disputed', 'incoming', 'reactivated_after', 'created_after', 'starts_after'])
  })

  it('a store matching two holds reports the first (guards_posted before starts_after)', () => {
    const r = classifyEndedStores([input({ postedGuardCount: 1, startDate: '2026-10-26' })], TODAY)
    expect(r.held[0].reason).toBe('guards_posted')
  })

  it('hold detail carries the counts and dates', () => {
    const r = classifyEndedStores([input({ postedGuardCount: 3, onLoanCount: 4, disputedCount: 5, incomingCount: 2, startDate: '2026-12-01', reactivatedOn: '2026-10-30' })], TODAY)
    expect(r.held[0].detail).toEqual({
      postedGuardCount: 3, onLoanCount: 4, onLoanLegacyCount: 0, disputedCount: 5, incomingCount: 2, startDate: '2026-12-01', keepOpenBy: null, keepOpenOn: null, statusChangedOn: null, // guards_posted wins: the date is reason-specific
    })
  })

  it('splits a mixed list', () => {
    const r = classifyEndedStores([input({ id: 'a' }), input({ id: 'b', isMainOffice: true }), input({ id: 'c' })], TODAY)
    expect(r.close.map((c) => c.id)).toEqual(['a', 'c'])
    expect(r.held.map((h) => h.id)).toEqual(['b'])
  })
})

describe('holdReasonText', () => {
  // Build the held record directly so each key's wording is tested whatever the classifier would pick.
  const held = (reason: AutoCloseHoldKey, over: Partial<EndedStoreInput> = {}) => {
    const s = input({ lastEnd: '2026-10-25', ...over })
    return {
      lastEnd: s.lastEnd,
      reason,
      detail: {
        postedGuardCount: s.postedGuardCount, onLoanCount: s.onLoanCount, onLoanLegacyCount: s.onLoanLegacyCount, disputedCount: s.disputedCount, incomingCount: s.incomingCount, startDate: s.startDate,
        statusChangedOn: s.reactivatedOn ?? s.createdOn, keepOpenBy: s.keepOpenBy, keepOpenOn: s.keepOpenOn,
      },
    }
  }

  it('grace', () => {
    expect(holdReasonText(held('grace'))).toBe('Manhours ended Oct 25, 2026 · inside the 3-day waiting period')
  })
  it('main_office', () => {
    expect(holdReasonText(held('main_office', { isMainOffice: true }))).toBe('Manhours ended Oct 25, 2026 · main office, never closed automatically')
  })
  it('live_subs', () => {
    expect(holdReasonText(held('live_subs', { hasLiveSubs: true }))).toBe('Manhours ended Oct 25, 2026 · it still has active sub-detachments')
  })
  it('guards_posted plural and singular', () => {
    expect(holdReasonText(held('guards_posted', { postedGuardCount: 3 }))).toBe('Manhours ended Oct 25, 2026 · 3 guards still posted')
    expect(holdReasonText(held('guards_posted', { postedGuardCount: 1 }))).toBe('Manhours ended Oct 25, 2026 · 1 guard still posted')
  })
  it('keep_open_requested names who chose it and when (admin), never a name for the SA', () => {
    expect(holdReasonText(held('keep_open_requested', { keepOpenRequested: true, keepOpenBy: 'Ana Admin', keepOpenOn: '2026-10-20' })))
      .toBe('Manhours ended Oct 25, 2026 · kept open — Ana Admin chose not to auto-close on Oct 20, 2026')
    expect(holdReasonText(held('keep_open_requested', { keepOpenRequested: true, keepOpenOn: '2026-10-20' })))
      .toBe('Manhours ended Oct 25, 2026 · kept open — an admin chose not to auto-close on Oct 20, 2026')
    expect(holdReasonText(held('keep_open_requested', { keepOpenRequested: true, keepOpenBy: 'Ana Admin', keepOpenOn: '2026-10-20' }), { audience: 'sa' }))
      .toBe('Manhours ended Oct 25, 2026 · kept open by an admin on Oct 20, 2026')
  })
  it('guard_on_loan singular and plural', () => {
    expect(holdReasonText(held('guard_on_loan', { onLoanCount: 1 }))).toBe('Manhours ended Oct 25, 2026 · a guard on loan is due back')
    expect(holdReasonText(held('guard_on_loan', { onLoanCount: 2 }))).toBe('Manhours ended Oct 25, 2026 · 2 guards on loan are due back')
  })
  it('guard_on_loan with only old acknowledged records: no "due back", no steer to cancel / undo (R3-F1)', () => {
    expect(holdReasonText(held('guard_on_loan', { onLoanCount: 1, onLoanLegacyCount: 1 })))
      .toBe("Manhours ended Oct 25, 2026 · an old loan record still names this store as the guard's home store — check the movement before closing")
    expect(holdReasonText(held('guard_on_loan', { onLoanCount: 2, onLoanLegacyCount: 2 })))
      .toBe("Manhours ended Oct 25, 2026 · 2 old loan records still name this store as the guards' home store — check the movements before closing")
    // a real (borrowed / flagged) loan among them keeps the normal wording
    expect(holdReasonText(held('guard_on_loan', { onLoanCount: 2, onLoanLegacyCount: 1 }))).toBe('Manhours ended Oct 25, 2026 · 2 guards on loan are due back')
  })
  it('movement_disputed singular and plural', () => {
    expect(holdReasonText(held('movement_disputed', { disputedCount: 1 }))).toBe('Manhours ended Oct 25, 2026 · a flagged movement could put a guard back here')
    expect(holdReasonText(held('movement_disputed', { disputedCount: 2 }))).toBe('Manhours ended Oct 25, 2026 · 2 flagged movements could put guards back here')
  })
  it('incoming singular and plural', () => {
    expect(holdReasonText(held('incoming', { incomingCount: 1 }))).toBe('Manhours ended Oct 25, 2026 · a guard is due to transfer in')
    expect(holdReasonText(held('incoming', { incomingCount: 2 }))).toBe('Manhours ended Oct 25, 2026 · 2 guards are due to transfer in')
  })
  it('reactivated_after names the date and says it stays open until an admin closes it by hand', () => {
    expect(holdReasonText(held('reactivated_after', { reactivatedOn: '2026-10-30' })))
      .toBe('Manhours ended Oct 25, 2026 · reopened on Oct 30, 2026 after being closed, so it stays open until an admin closes it by hand')
  })
  it('created_after names the date and leaves the decision to an admin', () => {
    expect(holdReasonText(held('created_after', { createdOn: '2026-10-30' })))
      .toBe('Manhours ended Oct 25, 2026 · added after its manhours ended (Oct 30, 2026) — close it by hand if that is right')
    // the assigned SA gets the fact, never an instruction to admins
    expect(holdReasonText(held('created_after', { createdOn: '2026-10-30' }), { audience: 'sa' }))
      .toBe('Manhours ended Oct 25, 2026 · added after its manhours ended (Oct 30, 2026)')
  })
  it('starts_after', () => {
    expect(holdReasonText(held('starts_after', { startDate: '2026-11-01' })))
      .toBe('Manhours ended Oct 25, 2026 · its start date (Nov 1, 2026) is after its manhours ended')
  })
})

// ── loadEndedStores: fake PostgREST client that evaluates the filters it is given ─────────────────

type Row = Record<string, unknown>
type Tables = Record<string, Row[]>
type Failure = { table: string; /** fail the Nth query (0-based) against that table */ nth?: number }

function get(row: Row, col: string): unknown {
  return col.split('.').reduce<unknown>((o, k) => (o == null ? o : (o as Row)[k]), row)
}

function fakeSb(tables: Tables, fail: Failure[] = [], pageLog?: string[], counts: Record<string, number> = {}): SupabaseClient {
  return {
    from: (table: string) => {
      // PR 2b removed the payroll-period hold: the reader must never touch payroll_periods again.
      if (table === 'payroll_periods') throw new Error('payroll_periods must not be read')
      const n = counts[table] ?? 0
      counts[table] = n + 1
      const preds: Array<(r: Row) => boolean> = []
      let range: [number, number] | null = null
      const b: Record<string, unknown> = {}
      b.select = () => b
      b.order = () => b
      b.eq = (c: string, v: unknown) => { preds.push((r) => get(r, c) === v); return b }
      b.neq = (c: string, v: unknown) => { preds.push((r) => get(r, c) !== v); return b }
      b.in = (c: string, vs: unknown[]) => {
        if (vs.length > 50) throw new Error(`.in() with ${vs.length} ids`)
        preds.push((r) => vs.includes(get(r, c)))
        return b
      }
      b.is = (c: string, v: unknown) => { preds.push((r) => (get(r, c) ?? null) === v); return b }
      b.not = (c: string, op: string, v: string) => {
        if (op === 'is' && v === null) { preds.push((r) => get(r, c) != null); return b }
        if (op !== 'in') throw new Error('unsupported not op')
        const list = v.slice(1, -1).split(',')
        // PostgREST NOT IN drops NULLs
        preds.push((r) => get(r, c) != null && !list.includes(String(get(r, c))))
        return b
      }
      // Only the one shape the reader uses: "<col>.is.null,<col>.not.in.(a,b,…)" (NULL passes; otherwise NOT IN).
      b.or = (expr: string) => {
        const m = /^(\w+)\.is\.null,\1\.not\.in\.\((.*)\)$/.exec(expr)
        if (!m) throw new Error(`unsupported or filter: ${expr}`)
        const list = m[2].split(',')
        preds.push((r) => get(r, m[1]) == null || !list.includes(String(get(r, m[1]))))
        return b
      }
      b.range = (from: number, to: number) => { range = [from, to]; return b }
      b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        const f = fail.find((x) => x.table === table && (x.nth === undefined || x.nth === n))
        let out: unknown
        if (f) {
          out = { data: null, error: { message: 'boom: secret detail', code: 'XX000' }, status: 500 }
        } else {
          let rows = (tables[table] ?? []).filter((r) => preds.every((p) => p(r)))
          if (range) {
            pageLog?.push(`${table}:${range[0]}-${range[1]}`)
            rows = rows.slice(range[0], range[1] + 1)
          }
          out = { data: rows, error: null, status: 200 }
        }
        return Promise.resolve(out).then(resolve, reject)
      }
      return b
    },
  } as unknown as SupabaseClient
}

const ACTIVE = { status: 'operational' }
const det = (id: string, over: Row = {}): Row => ({
  id, name: `Store ${id}`, status: 'operational', is_main_office: false, start_date: '2025-01-01',
  batch_id: 'b1', parent_detachment_id: null, ...over,
})
let idCounter = 0
const idof = (detachment_id: string, end_date: string | null, over: Row = {}): Row => ({
  id: `i${++idCounter}`, detachment_id, end_date, request_type: 'increase', post_type: 'permanent', detachments: ACTIVE,
  auto_close_when_ended: null, auto_close_answered_by: null, auto_close_answered_at: null, ...over,
})

/** the Trinoma M4 shape as the baseline world: one line 14–25 Oct, operational, no guards */
function baseTables(over: Tables = {}): Tables {
  return {
    idof_entries: [idof('s1', '2026-10-25')],
    detachments: [det('s1')],
    employees: [],
    detachment_status_history: [],
    guard_requests: [],
    guard_movement_reports: [],
    ...over,
  }
}

const load = (t: Tables, fail: Failure[] = []) => loadEndedStores(fakeSb(t, fail), TODAY)

describe('loadEndedStores — candidates', () => {
  it('McDo Trinoma M4 shape: one IDOF line 2026-10-14..2026-10-25, operational, no guards, → close', async () => {
    const t = baseTables({ idof_entries: [idof('s1', '2026-10-25', { start_date: '2026-10-14' })], detachments: [det('s1', { name: 'McDo Trinoma M4' })] })
    const r = await load(t)
    expect(r.held).toEqual([])
    expect(r.close).toEqual([{ id: 's1', name: 'McDo Trinoma M4', lastEnd: '2026-10-25', status: 'operational' }])
  })

  it('lastEnd is the max end_date across rows', async () => {
    const r = await load(baseTables({ idof_entries: [idof('s1', '2026-10-10'), idof('s1', '2026-10-25'), idof('s1', '2026-10-20')] }))
    expect(r.close[0].lastEnd).toBe('2026-10-25')
  })

  it("'decrease' rows (and any post_type) count as rows: a later decrease line moves lastEnd", async () => {
    const r = await load(baseTables({ idof_entries: [idof('s1', '2026-10-10'), idof('s1', '2026-11-08', { request_type: 'decrease', post_type: 'temporary' })] }))
    expect(r.close).toEqual([])
    expect(r.held[0]).toMatchObject({ reason: 'grace', lastEnd: '2026-11-08' })
  })

  it("a lone 'decrease' row makes the store a candidate", async () => {
    const r = await load(baseTables({ idof_entries: [idof('s1', '2026-10-25', { request_type: 'decrease' })] }))
    expect(r.close).toHaveLength(1)
  })

  it('a store with no IDOF rows is never a candidate', async () => {
    const r = await load(baseTables({ idof_entries: [], detachments: [det('s1')] }))
    expect(r).toEqual({ close: [], held: [] })
  })

  it('an open-ended row (null end_date) makes the store not a candidate', async () => {
    const r = await load(baseTables({ idof_entries: [idof('s1', '2026-10-25'), idof('s1', null)] }))
    expect(r).toEqual({ close: [], held: [] })
  })

  it('a row ending today or later makes the store not a candidate', async () => {
    expect(await load(baseTables({ idof_entries: [idof('s1', '2026-10-25'), idof('s1', TODAY)] }))).toEqual({ close: [], held: [] })
    expect(await load(baseTables({ idof_entries: [idof('s1', '2026-10-25'), idof('s1', '2026-12-31')] }))).toEqual({ close: [], held: [] })
  })

  it('stores whose status is not active are not candidates', async () => {
    const t = baseTables({ idof_entries: [idof('s1', '2026-10-25', { detachments: { status: 'terminated' } })], detachments: [det('s1', { status: 'terminated' })] })
    expect(await load(t)).toEqual({ close: [], held: [] })
  })

  it('single_post stores are candidates', async () => {
    const t = baseTables({ idof_entries: [idof('s1', '2026-10-25', { detachments: { status: 'single_post' } })], detachments: [det('s1', { status: 'single_post' })] })
    expect((await load(t)).close[0].status).toBe('single_post')
  })

  it('pages the IDOF read past 1000 rows', async () => {
    const many = Array.from({ length: 1500 }, (_, i) => idof(`x${i}`, '2026-10-25'))
    const log: string[] = []
    const t = baseTables({ idof_entries: [...many, idof('s1', '2026-10-25')], detachments: [det('s1')] })
    const r = await loadEndedStores(fakeSb(t, [], log), TODAY)
    expect(log.filter((l) => l.startsWith('idof_entries')).length).toBeGreaterThanOrEqual(2)
    expect(r.close.map((c) => c.id)).toEqual(['s1']) // x* have no detachment row → not classified
  })

  it('chunks candidate ids at 50 per .in() (fake throws on a larger list)', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `c${i}`)
    const t = baseTables({ idof_entries: ids.map((id) => idof(id, '2026-10-25')), detachments: ids.map((id) => det(id)) })
    const r = await load(t)
    expect(r.close).toHaveLength(120)
  })
})

describe('loadEndedStores — holds from the facts', () => {
  const only = async (over: Tables) => (await load(baseTables(over))).held[0]?.reason ?? 'close'

  it('main_office', async () => { expect(await only({ detachments: [det('s1', { is_main_office: true })] })).toBe('main_office') })

  it('live_subs: a non-terminated child holds, a terminated child does not', async () => {
    expect(await only({ detachments: [det('s1'), det('c1', { parent_detachment_id: 's1' })] })).toBe('live_subs')
    expect(await only({ detachments: [det('s1'), det('c1', { parent_detachment_id: 's1', status: 'terminated' })] })).toBe('close')
  })

  it('guards_posted: counts every non-inactive status incl. issued_assignment_order; ignores the five inactive ones', async () => {
    const emp = (status: string, id: string) => ({ id, detachment_id: 's1', status })
    const r = await load(baseTables({ employees: [
      emp('on_duty', 'e1'), emp('issued_assignment_order', 'e2'), emp('on_sick_leave', 'e3'),
      emp('dismissed', 'e4'), emp('backout', 'e5'), emp('resigned', 'e6'), emp('awol_permanent', 'e7'), emp('deceased', 'e8'),
    ] }))
    expect(r.held[0]).toMatchObject({ reason: 'guards_posted', detail: expect.objectContaining({ postedGuardCount: 3 }) })
    expect(await only({ employees: [emp('resigned', 'e1'), emp('deceased', 'e2')] })).toBe('close')
  })

  it('guards_posted: an employee whose status is NULL counts as posted (the SQL hold does)', async () => {
    const r = await load(baseTables({ employees: [{ id: 'e1', detachment_id: 's1', status: null }, { id: 'e2', detachment_id: 's1', status: 'resigned' }] }))
    expect(r.held[0]).toMatchObject({ reason: 'guards_posted', detail: expect.objectContaining({ postedGuardCount: 1 }) })
  })

  it('guard_on_loan: an applied, unreturned on_duty_borrowed loan whose prior store is this one holds (any expected_return, incl. none)', async () => {
    const loan = (over: Row = {}) => ({
      id: `m${++idCounter}`, movement_type: 'on_duty_borrowed', review_status: 'borrowed', applied_to_status: true, returned_at: null,
      prior_detachment_id: 's1', borrowed_to_detachment_id: 'other', detachment_id: 'other', expected_return: null, ...over,
    })
    expect(await only({ guard_movement_reports: [loan()] })).toBe('guard_on_loan')
    expect(await only({ guard_movement_reports: [loan({ expected_return: '2027-01-31' })] })).toBe('guard_on_loan')
    const r = await load(baseTables({ guard_movement_reports: [loan(), loan()] }))
    expect(r.held[0]).toMatchObject({ reason: 'guard_on_loan', detail: expect.objectContaining({ onLoanCount: 2 }) })
    // negatives
    // every applied review_status holds (R2-B1): a flagged loan is applied and its exits send the guard back here; so is legacy acknowledged
    expect(await only({ guard_movement_reports: [loan({ review_status: 'flagged' })] })).toBe('guard_on_loan')
    expect(await only({ guard_movement_reports: [loan({ review_status: 'acknowledged' })] })).toBe('guard_on_loan')
    // R3-F1: the legacy acknowledged loan is counted as such (the card then does not steer to cancel / undo)
    const legacy = await load(baseTables({ guard_movement_reports: [loan({ review_status: 'acknowledged' }), loan({ review_status: 'borrowed' })] }))
    expect(legacy.held[0].detail).toMatchObject({ onLoanCount: 2, onLoanLegacyCount: 1 })
    // not applied: pending / needs_review loans, or an applied_to_status=false row
    expect(await only({ guard_movement_reports: [loan({ review_status: 'pending', applied_to_status: false })] })).toBe('close')
    expect(await only({ guard_movement_reports: [loan({ review_status: 'borrowed', applied_to_status: false })] })).toBe('close')
    expect(await only({ guard_movement_reports: [loan({ returned_at: '2026-11-01T00:00:00Z' })] })).toBe('close')
    expect(await only({ guard_movement_reports: [loan({ review_status: 'withdrawn' })] })).toBe('close')
    expect(await only({ guard_movement_reports: [loan({ review_status: 'cancelled' })] })).toBe('close')
    expect(await only({ guard_movement_reports: [loan({ prior_detachment_id: 'zzz' })] })).toBe('close')
    expect(await only({ guard_movement_reports: [loan({ movement_type: 'assignment_order' })] })).toBe('close')
  })

  it('guard_on_loan (R3-F1): a loan the roster / stats import filed as a return (status_audit_id set) holds nothing; without the marker it holds', async () => {
    const loan = (id: string, over: Row = {}) => ({
      id, movement_type: 'on_duty_borrowed', review_status: 'acknowledged', applied_to_status: true, returned_at: null,
      prior_detachment_id: 's1', borrowed_to_detachment_id: 'other', detachment_id: 'other', ...over,
    })
    const filed = { movement_id: 'L1', status_audit_id: 77 }
    expect(await only({ guard_movement_reports: [loan('L1')], roster_import_movements: [filed] })).toBe('close')
    // positive controls: no provenance row; a provenance row of an import OUT-movement (status_audit_id null)
    expect(await only({ guard_movement_reports: [loan('L1')], roster_import_movements: [] })).toBe('guard_on_loan')
    expect(await only({ guard_movement_reports: [loan('L1')], roster_import_movements: [{ movement_id: 'L1', status_audit_id: null }] })).toBe('guard_on_loan')
    // only the filed one is dropped: a second, genuine loan still holds and is the only one counted
    const r = await load(baseTables({ guard_movement_reports: [loan('L1'), loan('L2', { review_status: 'borrowed' })], roster_import_movements: [filed] }))
    expect(r.held[0]).toMatchObject({ reason: 'guard_on_loan', detail: expect.objectContaining({ onLoanCount: 1, onLoanLegacyCount: 0 }) })
  })

  describe('movement_disputed (R2-F1): a flagged, applied movement that could write a not-inactive guard back onto the store', () => {
    const mv = (over: Row = {}) => ({
      id: `m${++idCounter}`, guard_id: 'e1', movement_type: 'assignment_order', review_status: 'flagged', applied_to_status: true,
      prior_status: 'on_duty', prior_detachment_id: 's1', borrowed_to_detachment_id: null, detachment_id: 'other', returned_at: null, ...over,
    })
    const gone = (status = 'resigned') => [{ id: 'e1', detachment_id: 's1', status }]

    it('(a) a flagged assignment order whose prior store is this one holds, counted per movement', async () => {
      expect(await only({ guard_movement_reports: [mv()] })).toBe('movement_disputed')
      const r = await load(baseTables({ guard_movement_reports: [mv(), mv()] }))
      expect(r.held[0]).toMatchObject({ reason: 'movement_disputed', detail: expect.objectContaining({ disputedCount: 2 }) })
    })
    it('(a) negatives: another prior store, not flagged, not applied, a pending / acknowledged / cancelled AO', async () => {
      expect(await only({ guard_movement_reports: [mv({ prior_detachment_id: 'zzz' })] })).toBe('close')
      for (const review_status of ['acknowledged', 'deployed', 'cancelled', 'withdrawn', 'pending']) {
        expect(await only({ guard_movement_reports: [mv({ review_status, applied_to_status: review_status !== 'pending' })] }), review_status).toBe('close')
      }
      expect(await only({ guard_movement_reports: [mv({ applied_to_status: false })] })).toBe('close')
    })
    it('(a) a flagged loan still out is guard_on_loan (counted once, not also disputed); a flagged loan already returned is disputed', async () => {
      const loan = (over: Row = {}) => mv({ movement_type: 'on_duty_borrowed', borrowed_to_detachment_id: 'other', ...over })
      const out = await load(baseTables({ guard_movement_reports: [loan()] }))
      expect(out.held[0]).toMatchObject({ reason: 'guard_on_loan', detail: expect.objectContaining({ onLoanCount: 1, disputedCount: 0 }) })
      const back = await load(baseTables({ guard_movement_reports: [loan({ returned_at: '2026-11-01T00:00:00Z' })] }))
      expect(back.held[0]).toMatchObject({ reason: 'movement_disputed', detail: expect.objectContaining({ onLoanCount: 0, disputedCount: 1 }) })
    })
    it('(b) a flagged resignation / backout / dismissal on a guard still on this store holds', async () => {
      for (const movement_type of ['resigned', 'backout', 'dismissed', 'awol_permanent', 'suspended']) {
        expect(await only({ employees: gone(), guard_movement_reports: [mv({ movement_type, prior_detachment_id: null })] }), movement_type).toBe('movement_disputed')
      }
    })
    it('(b) a NULL prior_status counts as not inactive (stricter); an inactive prior_status does not hold', async () => {
      const exit = (over: Row = {}) => mv({ movement_type: 'resigned', prior_detachment_id: null, ...over })
      expect(await only({ employees: gone(), guard_movement_reports: [exit({ prior_status: null })] })).toBe('movement_disputed')
      for (const prior_status of ['resigned', 'dismissed', 'backout', 'awol_permanent', 'deceased']) {
        expect(await only({ employees: gone(), guard_movement_reports: [exit({ prior_status })] }), prior_status).toBe('close')
      }
    })
    it('(b) negatives: guard on another store, not flagged, not applied', async () => {
      const exit = (over: Row = {}) => mv({ movement_type: 'resigned', prior_detachment_id: null, ...over })
      expect(await only({ employees: [{ id: 'e1', detachment_id: 'zzz', status: 'resigned' }], guard_movement_reports: [exit()] })).toBe('close')
      expect(await only({ employees: gone(), guard_movement_reports: [exit({ review_status: 'acknowledged' })] })).toBe('close')
      expect(await only({ employees: gone(), guard_movement_reports: [exit({ applied_to_status: false })] })).toBe('close')
    })
    it('(b) many inactive guards cause no per-guard fan-out: one movements read, then only the flagged guards\' store (R3-F2)', async () => {
      const emps = Array.from({ length: 130 }, (_, i) => ({ id: `g${i}`, detachment_id: 's1', status: 'resigned' }))
      const counts: Record<string, number> = {}
      const t = baseTables({ employees: emps, guard_movement_reports: [mv({ guard_id: 'g129', movement_type: 'resigned', prior_detachment_id: null })] })
      const r = await loadEndedStores(fakeSb(t, [], undefined, counts), TODAY)
      expect(r.held[0]).toMatchObject({ reason: 'movement_disputed', detail: expect.objectContaining({ disputedCount: 1 }) })
      // employees: the posted-only read (1 chunk, 1 candidate store) + the flagged guards' store (1 chunk) + the transfer subjects (none, no read)
      expect(counts.employees).toBe(2)
    })
    it('(b) a flagged exit of a guard on another store is not counted, and the movements of many flagged guards are looked up in chunks <= 50', async () => {
      const flagged = Array.from({ length: 120 }, (_, i) => mv({ guard_id: `f${i}`, movement_type: 'resigned', prior_detachment_id: null }))
      const emps = flagged.map((m, i) => ({ id: m.guard_id as string, detachment_id: i === 119 ? 's1' : 'zzz', status: 'resigned' }))
      const counts: Record<string, number> = {}
      const r = await loadEndedStores(fakeSb(baseTables({ employees: emps, guard_movement_reports: flagged }), [], undefined, counts), TODAY)
      expect(r.held[0]).toMatchObject({ reason: 'movement_disputed', detail: expect.objectContaining({ disputedCount: 1 }) })
      expect(counts.employees).toBe(1 + 3) // posted-only read + ceil(120 / 50) guard lookups
    })
    it('guards_posted still wins over movement_disputed', async () => {
      const emps = [...gone(), { id: 'e2', detachment_id: 's1', status: 'on_duty' }]
      expect(await only({ employees: emps, guard_movement_reports: [mv({ movement_type: 'resigned', prior_detachment_id: null })] })).toBe('guards_posted')
    })
  })

  it('incoming (a): a pending/approved/flagged unmaterialized transfer to the store holds', async () => {
    const gr = (status: string, over: Row = {}) => ({
      id: `g${++idCounter}`, request_type: 'transfer', status, subject_guard_id: 'e1', admin_assigned_detachment_id: 's1',
      materialized_movement_id: null, start_date: '2027-01-01', ...over,
    })
    const emps = [{ id: 'e1', detachment_id: 'other', status: 'on_duty' }]
    for (const s of ['approved', 'pending', 'flagged']) {
      expect(await only({ guard_requests: [gr(s)], employees: emps })).toBe('incoming')
    }
    expect(await only({ guard_requests: [gr('cancelled')], employees: emps })).toBe('close')
    expect(await only({ guard_requests: [gr('approved', { materialized_movement_id: 'm1' })], employees: emps })).toBe('close')
    expect(await only({ guard_requests: [gr('approved', { request_type: 'vacation_leave' })], employees: emps })).toBe('close')
    expect(await only({ guard_requests: [gr('approved', { admin_assigned_detachment_id: 'zzz' })], employees: emps })).toBe('close')
  })

  it('incoming (a): a transfer of a permanently-out guard does not hold', async () => {
    const gr = { id: 'g1', request_type: 'transfer', status: 'approved', subject_guard_id: 'e1', admin_assigned_detachment_id: 's1', materialized_movement_id: null }
    expect(await only({ guard_requests: [gr], employees: [{ id: 'e1', detachment_id: 'other', status: 'resigned' }] })).toBe('close')
    expect(await only({ guard_requests: [gr], employees: [{ id: 'e1', detachment_id: 'other', status: 'on_duty' }] })).toBe('incoming')
  })

  it('incoming (b): unapplied assignment_order to the store / on_duty_borrowed to the store holds', async () => {
    const gmr = (over: Row) => ({ id: `m${++idCounter}`, movement_type: 'assignment_order', review_status: 'pending', applied_to_status: false, detachment_id: 'other', borrowed_to_detachment_id: null, ...over })
    expect(await only({ guard_movement_reports: [gmr({ detachment_id: 's1' })] })).toBe('incoming')
    expect(await only({ guard_movement_reports: [gmr({ detachment_id: 's1', review_status: 'needs_review' })] })).toBe('incoming')
    expect(await only({ guard_movement_reports: [gmr({ movement_type: 'on_duty_borrowed', borrowed_to_detachment_id: 's1' })] })).toBe('incoming')
    // negatives
    expect(await only({ guard_movement_reports: [gmr({ detachment_id: 's1', applied_to_status: true })] })).toBe('close')
    expect(await only({ guard_movement_reports: [gmr({ detachment_id: 's1', review_status: 'acknowledged' })] })).toBe('close')
    expect(await only({ guard_movement_reports: [gmr({ movement_type: 'on_duty_borrowed', detachment_id: 's1', borrowed_to_detachment_id: 'other' })] })).toBe('close')
    expect(await only({ guard_movement_reports: [gmr({ movement_type: 'assignment_order', borrowed_to_detachment_id: 's1' })] })).toBe('close')
    expect(await only({ guard_movement_reports: [gmr({ movement_type: 'resigned', detachment_id: 's1' })] })).toBe('close')
  })

  it('incoming count adds (a) and (b)', async () => {
    const r = await load(baseTables({
      guard_requests: [{ id: 'g1', request_type: 'transfer', status: 'pending', subject_guard_id: 'e1', admin_assigned_detachment_id: 's1', materialized_movement_id: null }],
      employees: [{ id: 'e1', detachment_id: 'o', status: 'on_duty' }],
      guard_movement_reports: [{ id: 'm1', movement_type: 'assignment_order', review_status: 'pending', applied_to_status: false, detachment_id: 's1' }],
    }))
    expect(r.held[0].detail.incomingCount).toBe(2)
  })

  describe('status history: only a real reactivation (reactivated_after) or an INSERT (created_after) after lastEnd holds', () => {
    // lastEnd is 2026-10-25. 2026-10-25T15:59:59Z = 23:59:59 PHT that day; 2026-10-25T16:00:00Z = 00:00:00 PHT on 26 Oct.
    const h = (changed_at: string, old_status: string | null, new_status: string) =>
      ({ id: ++idCounter, detachment_id: 's1', changed_at, old_status, new_status })
    const verdict = async (rows: Row[]) => (await load(baseTables({ detachment_status_history: rows }))).held[0]
    const only2 = async (rows: Row[]) => (await verdict(rows))?.reason ?? 'close'

    it('an operational <-> single_post flip after lastEnd is NOT a reactivation: closes (was wrongly held on PR 1)', async () => {
      expect(await only2([h('2026-10-30T00:00:00Z', 'operational', 'single_post')])).toBe('close')
      expect(await only2([h('2026-10-30T00:00:00Z', 'single_post', 'operational')])).toBe('close')
    })
    it('the job\'s own row (active -> terminated) matches neither hold', async () => {
      expect(await only2([h('2026-10-30T00:00:00Z', 'operational', 'terminated')])).toBe('close')
    })
    it('terminate + reopen after the last day -> reactivated_after, carrying the PHT date (23:59:59 PHT on lastEnd does not, 00:00:00 PHT after it does)', async () => {
      expect(await only2([h('2026-10-25T15:59:59Z', 'terminated', 'operational')])).toBe('close')
      expect(await only2([h('2026-10-25T16:00:00Z', 'terminated', 'operational')])).toBe('reactivated_after')
      expect((await verdict([h('2026-10-25T16:00:00Z', 'terminated', 'operational')])).detail.statusChangedOn).toBe('2026-10-26')
      // single_post is an active status too
      expect(await only2([h('2026-10-30T00:00:00Z', 'terminated', 'single_post')])).toBe('reactivated_after')
    })
    it('EXISTS over every row, not the newest: a reopen followed by a later flip still holds', async () => {
      expect(await only2([h('2026-10-30T00:00:00Z', 'terminated', 'operational'), h('2026-11-02T00:00:00Z', 'operational', 'single_post')])).toBe('reactivated_after')
    })
    it('an auto-close followed by an undo (terminated -> operational) holds reactivated_after', async () => {
      expect(await only2([h('2026-11-01T00:00:00Z', 'operational', 'terminated'), h('2026-11-02T00:00:00Z', 'terminated', 'operational')])).toBe('reactivated_after')
    })
    it('a mistake-reactivation dated on or before lastEnd closes', async () => {
      expect(await only2([h('2026-10-20T00:00:00Z', 'terminated', 'operational')])).toBe('close')
    })
    it('INSERT after lastEnd -> created_after; on lastEnd -> closes; PHT midnight boundary', async () => {
      expect(await only2([h('2026-10-25T15:59:59Z', null, 'operational')])).toBe('close')
      expect(await only2([h('2026-10-25T16:00:00Z', null, 'operational')])).toBe('created_after')
      expect((await verdict([h('2026-10-30T00:00:00Z', null, 'operational')])).detail.statusChangedOn).toBe('2026-10-30')
    })
    it('INSERT-as-terminated then reopened -> reactivated_after wins over created_after', async () => {
      expect(await only2([h('2026-10-30T00:00:00Z', null, 'terminated'), h('2026-10-31T00:00:00Z', 'terminated', 'operational')])).toBe('reactivated_after')
    })
  })

  it('starts_after', async () => { expect(await only({ detachments: [det('s1', { start_date: '2026-10-26' })] })).toBe('starts_after') })

  it('grace is decided by the loader too (lastEnd 2026-11-08 holds, 2026-11-07 closes)', async () => {
    expect(await only({ idof_entries: [idof('s1', '2026-11-08')] })).toBe('grace')
    expect(await only({ idof_entries: [idof('s1', '2026-11-07')] })).toBe('close')
  })
})

describe('loadEndedStores — keep_open_requested (T5): an admin answered No on a line ending on the last day', () => {
  const no = (end: string, over: Row = {}) => idof('s1', end, { post_type: 'temporary', auto_close_when_ended: false, auto_close_answered_by: 'u1', auto_close_answered_at: '2026-10-20T01:00:00Z', ...over })
  const verdict = async (rows: Row[], extra: Tables = {}) => (await load(baseTables({ idof_entries: rows, ...extra }))).held[0]
  const emp = { user_id: 'u1', full_name: 'Ana Admin' }

  it('a No on the last line holds, with who and when (PHT date)', async () => {
    const h = await verdict([no('2026-10-25')], { employees: [emp as Row] })
    expect(h).toMatchObject({ reason: 'keep_open_requested', detail: { keepOpenBy: 'Ana Admin', keepOpenOn: '2026-10-20' } })
  })
  it('an admin with no employees row is named from profiles.full_name; an employees match wins over it', async () => {
    const profiles = [{ id: 'u1', full_name: 'Profile Ana' } as Row, { id: 'u3', full_name: '  Pat Profile ' } as Row]
    expect((await verdict([no('2026-10-25')], { profiles })).detail.keepOpenBy).toBe('Profile Ana')
    expect((await verdict([no('2026-10-25')], { profiles, employees: [emp as Row] })).detail.keepOpenBy).toBe('Ana Admin')
    expect((await verdict([no('2026-10-25', { auto_close_answered_by: 'u3' })], { profiles })).detail.keepOpenBy).toBe('Pat Profile')
  })
  it('no employee and no profile name leaves the generic "an admin" wording', async () => {
    const h = await verdict([no('2026-10-25')], { profiles: [{ id: 'u1', full_name: null } as Row] })
    expect(h.detail.keepOpenBy).toBeNull()
  })
  it('Yes and NULL (not asked) close as before', async () => {
    expect(await verdict([no('2026-10-25', { auto_close_when_ended: true })])).toBeUndefined()
    expect(await verdict([no('2026-10-25', { auto_close_when_ended: null })])).toBeUndefined()
  })
  it('a No on an EARLIER line with a later NULL line closes (only lines ending on lastEnd count)', async () => {
    expect(await verdict([no('2026-10-20'), idof('s1', '2026-10-25', { post_type: 'temporary' })])).toBeUndefined()
  })
  it('tied last lines with conflicting answers hold (a Yes never overrides a No) and credit the No, never the Yes', async () => {
    const yes = idof('s1', '2026-10-25', { post_type: 'temporary', auto_close_when_ended: true, auto_close_answered_by: 'u2', auto_close_answered_at: '2026-10-19T01:00:00Z' })
    const h = await verdict([yes, no('2026-10-25')], { employees: [emp as Row, { user_id: 'u2', full_name: 'Yes Person' } as Row] })
    expect(h).toMatchObject({ reason: 'keep_open_requested', detail: { keepOpenBy: 'Ana Admin' } })
  })
  it('two No answers: the earliest answered_at is credited; equal timestamps attribute by id; NULL stamps rank last', async () => {
    const early = no('2026-10-25', { id: 'b', auto_close_answered_at: '2026-10-18T01:00:00Z', auto_close_answered_by: 'u2' })
    const late = no('2026-10-25', { id: 'a', auto_close_answered_at: '2026-10-21T01:00:00Z' })
    const people = [emp as Row, { user_id: 'u2', full_name: 'Early Bird' } as Row]
    expect((await verdict([late, early], { employees: people })).detail.keepOpenBy).toBe('Early Bird')
    const tieA = no('2026-10-25', { id: 'a', auto_close_answered_at: '2026-10-18T01:00:00Z', auto_close_answered_by: 'u1' })
    const tieB = no('2026-10-25', { id: 'b', auto_close_answered_at: '2026-10-18T01:00:00Z', auto_close_answered_by: 'u2' })
    expect((await verdict([tieB, tieA], { employees: people })).detail.keepOpenBy).toBe('Ana Admin')
    const noStamp = no('2026-10-25', { id: 'a', auto_close_answered_at: null, auto_close_answered_by: 'u1' })
    const stamped = no('2026-10-25', { id: 'z', auto_close_answered_at: '2026-10-18T01:00:00Z', auto_close_answered_by: 'u2' })
    expect((await verdict([noStamp, stamped], { employees: people })).detail.keepOpenBy).toBe('Early Bird')
  })
  it('an unknown answerer reads "an admin"; it ranks after grace and before every other hold', async () => {
    const h = await verdict([no('2026-10-25', { auto_close_answered_by: null })], { employees: [{ id: 'g1', detachment_id: 's1', status: 'on_duty' } as Row] })
    expect(h.reason).toBe('keep_open_requested')
    expect(holdReasonText(h)).toBe('Manhours ended Oct 25, 2026 · kept open — an admin chose not to auto-close on Oct 20, 2026')
    expect((await verdict([no('2026-11-08')])).reason).toBe('grace')
  })
})

describe('loadEndedStores — no payroll-period hold (auto-close PR 2b)', () => {
  // The fake client throws if payroll_periods is read, so every case below also proves the reader never asks.
  const verdict = async (over: Tables) => (await load(baseTables(over))).held[0]?.reason ?? 'close'

  it('three days past the last day with an OPEN payroll period in the data → close', async () => {
    const open = { id: 'p1', batch_id: 'b1', status: 'open', start_date: '2026-11-01', end_date: '2026-11-15' }
    expect(await verdict({ idof_entries: [idof('s1', '2026-11-07')], payroll_periods: [open] })).toBe('close')
  })

  it('a store with no payroll batch closes', async () => {
    expect(await verdict({ detachments: [det('s1', { batch_id: null })] })).toBe('close')
  })

  it('no covering period, a period of another batch, two covering periods: none of it matters', async () => {
    expect(await verdict({ payroll_periods: [] })).toBe('close')
    expect(await verdict({ payroll_periods: [{ id: 'p1', batch_id: 'b2', status: 'closed', start_date: '2026-10-16', end_date: '2026-10-31' }] })).toBe('close')
    const cover = { id: 'p1', batch_id: 'b1', status: 'open', start_date: '2026-10-16', end_date: '2026-10-31' }
    expect(await verdict({ payroll_periods: [cover, { ...cover, id: 'p2' }] })).toBe('close')
  })

  it('the hold set no longer contains a period key', () => {
    expect(AUTO_CLOSE_HOLD_ORDER.some((k) => String(k).startsWith('period_'))).toBe(false)
  })
})

describe('loadEndedStores — read errors never produce a partial list', () => {
  const tablesToBreak = ['idof_entries', 'detachments', 'employees', 'detachment_status_history', 'guard_requests', 'guard_movement_reports']

  it.each(tablesToBreak)('a failed %s read throws a constant-message error', async (table) => {
    const t = baseTables()
    await expect(load(t, [{ table }])).rejects.toThrow('Auto-close read failed')
    await expect(load(t, [{ table }])).rejects.not.toThrow(/secret/)
  })

  it('the second detachments read (children) failing also throws', async () => {
    await expect(load(baseTables(), [{ table: 'detachments', nth: 1 }])).rejects.toThrow('Auto-close read failed')
  })

  it('the second movement read (borrowed) failing also throws', async () => {
    await expect(load(baseTables(), [{ table: 'guard_movement_reports', nth: 1 }])).rejects.toThrow('Auto-close read failed')
  })

  it('the third movement read (loans out) failing also throws', async () => {
    await expect(load(baseTables(), [{ table: 'guard_movement_reports', nth: 2 }])).rejects.toThrow('Auto-close read failed')
  })

  it('the subject-guard status read failing throws', async () => {
    const t = baseTables({ guard_requests: [{ id: 'g1', request_type: 'transfer', status: 'approved', subject_guard_id: 'e1', admin_assigned_detachment_id: 's1', materialized_movement_id: null }] })
    // employees query #0 = posted guards, #1 = subject statuses
    await expect(load(t, [{ table: 'employees', nth: 1 }])).rejects.toThrow('Auto-close read failed')
  })

  it('a paged IDOF read that fails on its second page throws, not a short list', async () => {
    const many = Array.from({ length: 1500 }, (_, i) => idof(`x${i}`, '2026-10-25'))
    const t = baseTables({ idof_entries: [idof('s1', '2026-10-25'), ...many] })
    await expect(load(t, [{ table: 'idof_entries', nth: 1 }])).rejects.toThrow('Auto-close read failed')
  })
})
