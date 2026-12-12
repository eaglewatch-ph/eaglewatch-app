import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// The Borrowed Guards page counts each visible guard's OPEN loans with one bounded read (O22): chunked ids (h12), paged past the
// 1,000-row response ceiling with a unique tiebreak (h17/h18), any detachment (the ?det= filter must not hide a sibling loan), and
// a failed read (a returned error OR a rejection) leaves the notice off while the page still renders. The main query's own error
// renders an error state instead of an empty table (h19).

type Call = { table: string; filters: Array<[string, unknown]>; ins: Array<[string, string[]]>; orders: string[]; range: [number, number] | null }

const state = vi.hoisted(() => ({
  main: { data: [] as unknown[], error: null as unknown },
  openLoans: [] as Array<{ id: string; guard_id: string }>,
  employees: [] as Array<{ id: string; status: string | null; detachment_id: string | null }>,
  openLoanError: null as null | 'returned' | 'thrown',
  calls: [] as unknown[],
  captured: null as null | Record<string, unknown>,
  consoleError: null as unknown,
}))

function makeQuery(table: string) {
  const call: Call = { table, filters: [], ins: [], orders: [], range: null }
  state.calls.push(call)
  const q: Record<string, unknown> = {}
  q.select = () => q
  q.eq = (c: string, v: unknown) => { call.filters.push([c, v]); return q }
  q.is = (c: string, v: unknown) => { call.filters.push([c, v]); return q }
  q.in = (c: string, v: string[]) => { call.ins.push([c, v]); return q }
  q.order = (c: string) => { call.orders.push(c); return q }
  q.range = (from: number, to: number) => { call.range = [from, to]; return q }
  q.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
    let result: Promise<unknown>
    if (table === 'guard_movement_reports' && call.ins.length > 0) {
      if (state.openLoanError === 'thrown') result = Promise.reject(new Error('boom secret_sql_text'))
      else if (state.openLoanError === 'returned') result = Promise.resolve({ data: null, error: { message: 'secret_sql_text' }, status: 500 })
      else {
        const ids = new Set(call.ins[0][1])
        const rows = state.openLoans.filter((r) => ids.has(r.guard_id)).sort((a, b) => a.id.localeCompare(b.id))
        const [from, to] = call.range ?? [0, rows.length]
        result = Promise.resolve({ data: rows.slice(from, to + 1), error: null, status: 200 })
      }
    } else if (table === 'guard_movement_reports') {
      result = Promise.resolve({ data: state.main.data, error: state.main.error, status: 200 })
    } else if (table === 'employees' && call.ins.length > 0) {
      const ids = new Set(call.ins[0][1])
      result = Promise.resolve({ data: state.employees.filter((e) => ids.has(e.id)), error: null, status: 200 })
    } else {
      result = Promise.resolve({ data: [], error: null, status: 200 })
    }
    return result.then(resolve, reject)
  }
  return q
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => makeQuery(t) }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({ isSuperAdmin: false }), canEditSection: () => true }))
vi.mock('@/lib/detachments/coverage', () => ({ getCoverageForDetachments: async () => new Map() }))
const resolveUserNames = vi.hoisted(() => vi.fn())
vi.mock('@/lib/movements/resolve-user-names', () => ({ resolveUserNames }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-12' }))
vi.mock('@/components/nav/GuardMovementTabBarLive', () => ({ default: () => null }))
vi.mock('@/components/movements/GuardMovementFilterControls', () => ({ default: () => null }))
vi.mock('@/components/admin/movements/BorrowedView', () => ({
  default: (props: Record<string, unknown>) => {
    state.captured = props
    return null
  },
}))

import BorrowedPage from '../page'

type PageRow = {
  id: string; guardId: string; openLoanCount: number
  returnedAt: string | null; returnedByName: string | null; submittedByName: string | null; placementReviewHref: string | null
}
const mainRow = (id: string, guardId: string, extra: Record<string, unknown> = {}) => ({
  id, guard_id: guardId, effective_date: '2026-11-01', expected_return: '2026-11-20', returned_at: null, notes: null, reviewer_notes: null,
  created_at: '2026-11-01T00:00:00Z', submitted_by: null, prior_detachment_id: 'dh', borrowed_to_detachment_id: 'db',
  guard: { full_name: 'Guard ' + guardId, guard_code: 'C-' + guardId }, home: { name: 'Home' }, borrowing: { name: 'Borrow' }, ...extra,
})
const rowsProp = () => (state.captured?.rows ?? []) as PageRow[]
// Render the async server component to its element tree (BorrowedView is a capturing stub), then render the stub.
async function renderPage(search: Record<string, string> = {}) {
  const tree = await BorrowedPage({ searchParams: Promise.resolve(search) })
  const { renderToStaticMarkup } = await import('react-dom/server')
  return renderToStaticMarkup(tree)
}

beforeEach(() => {
  state.main = { data: [], error: null }
  state.openLoans = []
  state.employees = []
  state.openLoanError = null
  state.calls = []
  state.captured = null
  resolveUserNames.mockReset()
  resolveUserNames.mockResolvedValue(new Map())
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('Borrowed page: per-guard open-loan counts (O22)', () => {
  it('passes guardId and the real open-loan count to each row', async () => {
    state.main.data = [mainRow('l1', 'g1'), mainRow('l2', 'g1'), mainRow('l3', 'g2')]
    state.openLoans = [{ id: 'l1', guard_id: 'g1' }, { id: 'l2', guard_id: 'g1' }, { id: 'l3', guard_id: 'g2' }]
    await renderPage()
    expect(rowsProp().map((r) => [r.id, r.guardId, r.openLoanCount])).toEqual([['l1', 'g1', 2], ['l2', 'g1', 2], ['l3', 'g2', 1]])
  })

  it('counts a sibling loan at ANOTHER detachment than the ?det= filter (the open-loan read carries no detachment filter)', async () => {
    state.main.data = [mainRow('l1', 'g1', { borrowed_to_detachment_id: 'dX' })]
    state.openLoans = [{ id: 'l1', guard_id: 'g1' }, { id: 'l9', guard_id: 'g1' }] // l9 is at some other detachment
    await renderPage({ det: 'dX' })
    expect(rowsProp()[0].openLoanCount).toBe(2)
    const loanReads = (state.calls as Call[]).filter((c) => c.table === 'guard_movement_reports' && c.ins.length > 0)
    expect(loanReads.length).toBeGreaterThan(0)
    for (const c of loanReads) {
      expect(c.filters).toEqual(
        expect.arrayContaining([['movement_type', 'on_duty_borrowed'], ['review_status', 'borrowed']]),
      )
      expect(c.filters.map(([k]) => k)).not.toContain('borrowed_to_detachment_id')
      expect(c.filters.map(([k]) => k)).toContain('returned_at')
    }
  })

  it('pages past the 1,000-row ceiling: a guard whose two loans straddle the page boundary still counts 2', async () => {
    // 40 filler guards hold 999 open loans (ids a-0000..a-0998); the target guard's two loans sort last, at positions 1000 and 1001, so
    // they fall on different pages of the single (<= 50 ids) chunk: a read that stopped at the first page would count 1.
    const loans: Array<{ id: string; guard_id: string }> = []
    for (let i = 0; i < 999; i++) loans.push({ id: 'a-' + String(i).padStart(4, '0'), guard_id: 'g-filler-' + (i % 40) })
    loans.push({ id: 'b-0000', guard_id: 'g-target' }, { id: 'b-0001', guard_id: 'g-target' })
    state.openLoans = loans
    state.main.data = [mainRow('b-0000', 'g-target'), ...Array.from({ length: 40 }, (_, i) => mainRow('f' + i, 'g-filler-' + i))]
    await renderPage()
    const target = rowsProp().find((r) => r.guardId === 'g-target')
    expect(target?.openLoanCount).toBe(2)
    const paged = (state.calls as Call[]).filter((c) => c.ins.length > 0 && c.range)
    expect(paged.map((c) => c.range![0])).toEqual(expect.arrayContaining([0, 1000]))
    for (const c of paged) expect(c.orders).toContain('id') // unique tiebreak (h17)
  })

  it('splits 100+ guards across chunks of at most 50 ids (h12)', async () => {
    state.main.data = Array.from({ length: 120 }, (_, i) => mainRow('m' + i, 'g' + i))
    await renderPage()
    const reads = (state.calls as Call[]).filter((c) => c.table === 'guard_movement_reports' && c.ins.length > 0)
    expect(reads.length).toBe(3)
    for (const c of reads) expect(c.ins[0][1].length).toBeLessThanOrEqual(50)
    expect(reads.flatMap((c) => c.ins[0][1]).length).toBe(120)
  })

  it.each(['returned', 'thrown'] as const)('a %s read error leaves the page rendering with count 1 (no notice) and logs a constant line', async (mode) => {
    state.main.data = [mainRow('l1', 'g1'), mainRow('l2', 'g1')]
    state.openLoanError = mode
    await expect(renderPage()).resolves.toBeTypeOf('string')
    expect(rowsProp().map((r) => r.openLoanCount)).toEqual([1, 1])
    const logged = JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls)
    expect(logged).not.toContain('secret_sql_text')
    expect(logged).toContain('open-loan count read failed')
  })

  it('the MAIN query\'s error renders an error state, not an empty table', async () => {
    state.main = { data: null as unknown as unknown[], error: { message: 'secret_sql_text' } }
    const html = await renderPage()
    expect(state.captured).toBeNull() // BorrowedView is not rendered with fake-empty rows
    expect(html).toContain('Could not load the borrowed guards')
    expect(html).not.toContain('secret_sql_text')
  })
})

describe('Borrowed page: who returned a loan (PR 4b Task 11, B6)', () => {
  it('resolves submitter and returner names in ONE resolveUserNames call over the deduped union, never sending a NULL', async () => {
    resolveUserNames.mockResolvedValue(new Map([['u-sub', 'Sue Submit'], ['u-ret', 'Ana Cruz']]))
    state.main.data = [
      mainRow('l1', 'g1', { submitted_by: 'u-sub', returned_by: 'u-ret', returned_at: '2026-11-10T16:30:00Z' }),
      mainRow('l2', 'g2', { submitted_by: 'u-ret', returned_by: null, returned_at: '2026-11-10T16:30:00Z' }), // one id is a submitter here and a returner above
      mainRow('l3', 'g3', { submitted_by: null, returned_by: null }),
    ]
    await renderPage()
    expect(resolveUserNames).toHaveBeenCalledTimes(1)
    const ids = resolveUserNames.mock.calls[0][1] as string[]
    expect([...ids].sort()).toEqual(['u-ret', 'u-sub'])
    const byId = Object.fromEntries(rowsProp().map((r) => [r.id, r]))
    expect(byId.l1).toMatchObject({ submittedByName: 'Sue Submit', returnedByName: 'Ana Cruz', returnedAt: '2026-11-10T16:30:00Z' })
    expect(byId.l2).toMatchObject({ submittedByName: 'Ana Cruz', returnedByName: null })
    expect(byId.l3).toMatchObject({ submittedByName: null, returnedByName: null })
  })

  it('a returned_by the resolver cannot name stays null (the view shows no guessed name)', async () => {
    state.main.data = [mainRow('l1', 'g1', { returned_by: 'u-gone', returned_at: '2026-11-10T16:30:00Z' })]
    await renderPage()
    expect(rowsProp()[0].returnedByName).toBeNull()
  })

  it('page.tsx selects returned_by and keeps no inline .in(\'user_id\' / .in(\'id\' resolver', () => {
    const src = readFileSync(join(__dirname, '..', 'page.tsx'), 'utf8')
    expect(src).toMatch(/\breturned_by\b/)
    expect(src).not.toContain(".in('user_id'")
    expect(src).not.toContain(".in('id'")
  })
})

describe('Borrowed page: Review placement on returned loans (#1907, R1-F1)', () => {
  const G_STAMP = '11111111-1111-4111-8111-111111111111' // stamp-only return, guard still borrowed
  const G_MOVED = '22222222-2222-4222-8222-222222222222' // restored by its own return, transferred later
  const G_UNPLACED = '33333333-3333-4333-8333-333333333333' // restored (store closed), no detachment now
  const returnedAt = '2026-11-10T16:30:00Z'

  it('a stamp-only returned loan (no link) passes the shortcut through; a linked loan does not, unless the guard is unplaced', async () => {
    state.main.data = [
      mainRow('l1', G_STAMP, { returned_at: returnedAt, return_status_audit_id: null }),
      mainRow('l2', G_MOVED, { returned_at: returnedAt, return_status_audit_id: 501 }),
      mainRow('l3', G_UNPLACED, { returned_at: returnedAt, return_status_audit_id: 502 }),
    ]
    state.employees = [
      { id: G_STAMP, status: 'borrowed', detachment_id: 'db' },
      { id: G_MOVED, status: 'on_duty', detachment_id: 'elsewhere' },
      { id: G_UNPLACED, status: 'on_duty', detachment_id: null },
    ]
    await renderPage({ filter: 'returned' })
    const byId = Object.fromEntries(rowsProp().map((r) => [r.id, r.placementReviewHref]))
    expect(byId.l1).toBe(`/dashboard/admin/deployment/guard-movement?new=${G_STAMP}&type=assignment_order&review=placement`)
    expect(byId.l2).toBeNull()
    expect(byId.l3).toBe(`/dashboard/admin/deployment/guard-movement?new=${G_UNPLACED}&type=assignment_order&review=placement`)
  })

  it('the page reads return_status_audit_id on the loans', () => {
    const src = readFileSync(join(__dirname, '..', 'page.tsx'), 'utf8')
    expect(src).toMatch(/\breturn_status_audit_id\b/)
  })
})
