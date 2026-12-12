import { describe, it, expect, vi } from 'vitest'
import {
  pickWindowDmc, loadWindowDmc, pickWindowDmcsBySa, loadWindowDmcsBySa, windowStatusLabel,
  rollupStatusLabel, WINDOW_STATUS_TITLE,
  type WindowDmc, type WindowDmcWithSa,
} from '@/lib/sa-payroll/window-dmc'

const row = (id: string, over: Partial<WindowDmc> = {}): WindowDmc => ({
  id, payroll_period_id: `p-${id}`, review_status: 'pending', submitted_at: null,
  reviewer_notes: null, reviewed_at: null, created_at: '2026-05-01T00:00:00Z', ...over,
})

describe('pickWindowDmc', () => {
  it('none → null; one → it', () => {
    expect(pickWindowDmc([], new Map())).toBeNull()
    expect(pickWindowDmc([row('a')], new Map())?.id).toBe('a')
  })
  it('a submitted twin wins over a draft with overrides', () => {
    const draft = row('a'), sub = row('b', { submitted_at: '2026-05-16T00:00:00Z' })
    // Both input orders: a 2-element sort only exercises one comparator argument order.
    expect(pickWindowDmc([draft, sub], new Map([['a', 9]]))?.id).toBe('b')
    expect(pickWindowDmc([sub, draft], new Map([['a', 9]]))?.id).toBe('b')
  })
  it('a decided twin (approved, submitted_at kept) wins', () => {
    expect(pickWindowDmc([row('a'), row('b', { review_status: 'approved', submitted_at: '2026-05-16T00:00:00Z' })], new Map())?.id).toBe('b')
  })
  it('a decided twin with no submitted_at still counts as settled', () => {
    expect(pickWindowDmc([row('a'), row('b', { review_status: 'denied' })], new Map([['a', 9]]))?.id).toBe('b')
    expect(pickWindowDmc([row('b', { review_status: 'denied' }), row('a')], new Map([['a', 9]]))?.id).toBe('b')
  })
  it('between settled twins, the newest submitted_at wins', () => {
    const a = row('a', { submitted_at: '2026-05-16T00:00:00Z' })
    const b = row('b', { submitted_at: '2026-05-17T00:00:00Z' })
    expect(pickWindowDmc([a, b], new Map())?.id).toBe('b')
    expect(pickWindowDmc([b, a], new Map())?.id).toBe('b')
  })
  it('settled twins with the same submitted_at fall back to oldest created, then lowest id', () => {
    const s = '2026-05-16T00:00:00Z'
    expect(pickWindowDmc([row('b', { submitted_at: s }), row('a', { submitted_at: s })], new Map())?.id).toBe('a')
    expect(pickWindowDmc([row('b', { submitted_at: s, created_at: '2026-04-30T00:00:00Z' }), row('a', { submitted_at: s })], new Map())?.id).toBe('b')
  })
  it('between drafts, the one holding overrides wins', () => {
    expect(pickWindowDmc([row('a'), row('b')], new Map([['b', 3]]))?.id).toBe('b')
    expect(pickWindowDmc([row('b'), row('a')], new Map([['b', 3]]))?.id).toBe('b')
  })
  it('tie → oldest created, then lowest id (deterministic)', () => {
    expect(pickWindowDmc([row('b'), row('a', { created_at: '2026-04-30T00:00:00Z' })], new Map())?.id).toBe('a')
    expect(pickWindowDmc([row('b'), row('a')], new Map())?.id).toBe('a')
  })
  it('does not mutate its input', () => {
    const rows = [row('b'), row('a')]
    pickWindowDmc(rows, new Map())
    expect(rows.map((r) => r.id)).toEqual(['b', 'a'])
  })
})

// A fake client that records every query it is asked to run.
type Call = { table: string; select?: string; eq: [string, unknown][]; in: [string, unknown[]][] }
function fakeClient(tables: Record<string, { data?: unknown; error?: unknown }>) {
  const calls: Call[] = []
  const client = {
    from(table: string) {
      const call: Call = { table, eq: [], in: [] }
      calls.push(call)
      const q: Record<string, unknown> = {
        select(s: string) { call.select = s; return q },
        eq(col: string, v: unknown) { call.eq.push([col, v]); return q },
        in(col: string, v: unknown[]) { call.in.push([col, v]); return q },
        then(res: (v: unknown) => void) {
          const t = tables[table] ?? {}
          res({ data: t.data ?? null, error: t.error ?? null })
        },
      }
      return q
    },
  }
  return { client, calls }
}
const W = { saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const withWindow = (r: WindowDmc) => ({ ...r, payroll_periods: { start_date: '2026-05-01', end_date: '2026-05-15' } })

describe('loadWindowDmc', () => {
  it('queries sa_payroll_dmcs by SA + the period WINDOW (inner-joined), never by payroll_period_id', async () => {
    const { client, calls } = fakeClient({ sa_payroll_dmcs: { data: [withWindow(row('a'))] } })
    const out = await loadWindowDmc(client, W)
    expect(out).toEqual({ ok: true, dmc: row('a') })
    expect(calls).toHaveLength(1) // one row → no override read
    expect(calls[0].table).toBe('sa_payroll_dmcs')
    expect(calls[0].select).toContain('payroll_periods!inner(start_date, end_date)')
    expect(calls[0].eq).toEqual([
      ['sa_id', 'sa-1'],
      ['payroll_periods.start_date', '2026-05-01'],
      ['payroll_periods.end_date', '2026-05-15'],
    ])
    expect(calls[0].eq.map(([c]) => c)).not.toContain('payroll_period_id')
  })
  it('no row → { ok: true, dmc: null }', async () => {
    const { client } = fakeClient({ sa_payroll_dmcs: { data: [] } })
    expect(await loadWindowDmc(client, W)).toEqual({ ok: true, dmc: null })
  })
  it('strips the joined payroll_periods embed from the returned row', async () => {
    const { client } = fakeClient({ sa_payroll_dmcs: { data: [withWindow(row('a'))] } })
    const out = await loadWindowDmc(client, W)
    expect(out.ok && out.dmc && 'payroll_periods' in out.dmc).toBe(false)
  })
  it('twins under two period ids: reads their overrides and picks the draft that holds them', async () => {
    const { client, calls } = fakeClient({
      sa_payroll_dmcs: { data: [withWindow(row('a')), withWindow(row('b'))] },
      sa_payroll_cell_overrides: { data: [{ payroll_dmc_id: 'b' }, { payroll_dmc_id: 'b' }] },
    })
    const out = await loadWindowDmc(client, W)
    expect(out).toEqual({ ok: true, dmc: row('b') })
    expect(calls[1].table).toBe('sa_payroll_cell_overrides')
    expect(calls[1].in).toEqual([['payroll_dmc_id', ['a', 'b']]])
  })
  it('twins: a submitted row wins even when the other draft holds all the overrides', async () => {
    const sub = row('b', { submitted_at: '2026-05-16T00:00:00Z' })
    const { client } = fakeClient({
      sa_payroll_dmcs: { data: [withWindow(row('a')), withWindow(sub)] },
      sa_payroll_cell_overrides: { data: [{ payroll_dmc_id: 'a' }] },
    })
    expect(await loadWindowDmc(client, W)).toEqual({ ok: true, dmc: sub })
  })
  it('a failed DMC read is { ok: false } — never "no DMC yet"', async () => {
    const { client } = fakeClient({ sa_payroll_dmcs: { error: { message: 'boom' } } })
    expect(await loadWindowDmc(client, W)).toEqual({ ok: false })
  })
  it('a failed override read (twins) is { ok: false }, not a guess', async () => {
    const { client } = fakeClient({
      sa_payroll_dmcs: { data: [withWindow(row('a')), withWindow(row('b'))] },
      sa_payroll_cell_overrides: { error: { message: 'boom' } },
    })
    expect(await loadWindowDmc(client, W)).toEqual({ ok: false })
  })
})

const wrow = (id: string, sa: string, over: Partial<WindowDmcWithSa> = {}): WindowDmcWithSa => ({
  id, sa_id: sa, payroll_period_id: `p-${id}`, review_status: 'pending', submitted_at: null,
  reviewer_notes: null, reviewed_at: null, created_at: '2026-05-01T00:00:00Z', ...over,
})

describe('pickWindowDmcsBySa', () => {
  it('one entry per SA; a submitted twin beats a draft twin regardless of row order', () => {
    const m = pickWindowDmcsBySa([
      wrow('a', 'sa-1', { submitted_at: '2026-05-16T00:00:00Z' }),
      wrow('b', 'sa-1'),
      wrow('c', 'sa-2'),
    ])
    expect(m.get('sa-1')?.id).toBe('a')
    expect(m.get('sa-2')?.id).toBe('c')
    const reversed = pickWindowDmcsBySa([wrow('b', 'sa-1'), wrow('a', 'sa-1', { submitted_at: '2026-05-16T00:00:00Z' })])
    expect(reversed.get('sa-1')?.id).toBe('a')
  })
})

describe('windowStatusLabel', () => {
  it('maps the shared status rule', () => {
    expect(windowStatusLabel(undefined)).toBe('draft')
    expect(windowStatusLabel({ review_status: 'pending', submitted_at: null })).toBe('draft')
    expect(windowStatusLabel({ review_status: 'pending', submitted_at: 'x' })).toBe('submitted')
    expect(windowStatusLabel({ review_status: 'approved', submitted_at: 'x' })).toBe('approved')
    expect(windowStatusLabel({ review_status: 'denied', submitted_at: 'x' })).toBe('denied')
  })
})

// loadWindowDmcsBySa pages through fetchAllRows, so this fake also answers order/range.
// `pages` (when given) answers successive range() calls page by page. `ops` records every
// order()/range() in call order, so paging tests can assert a stable sort key per page.
function pagedFake(result: { data?: unknown[]; error?: unknown; pages?: unknown[][] }) {
  const ops: string[] = []
  let page = 0
  const calls: { table: string; select?: string; eq: [string, unknown][]; in: [string, string[]][] }[] = []
  const client = {
    from(table: string) {
      const call = { table, eq: [] as [string, unknown][], in: [] as [string, string[]][] } as (typeof calls)[number]
      calls.push(call)
      const q: Record<string, unknown> = {
        select(s: string) { call.select = s; return q },
        eq(c: string, v: unknown) { call.eq.push([c, v]); return q },
        in(c: string, v: string[]) { call.in.push([c, v]); return q },
        order(col: string, o?: { ascending?: boolean }) { ops.push(`order:${col}:${o?.ascending === false ? 'desc' : 'asc'}`); return q },
        range(a: number, b: number) {
          ops.push(`range:${a}-${b}`)
          const data = result.pages ? (result.pages[page++] ?? []) : (result.data ?? null)
          return Promise.resolve({ data, error: result.error ?? null })
        },
      }
      return q
    },
  }
  return { client, calls, ops }
}
const WB = { saIds: ['sa-1', 'sa-2'], periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const wWin = (r: WindowDmcWithSa) => ({ ...r, payroll_periods: { start_date: '2026-05-01', end_date: '2026-05-15' } })

describe('loadWindowDmcsBySa', () => {
  it('queries sa_payroll_dmcs by the SA ids + the period WINDOW (inner-joined), never by payroll_period_id', async () => {
    const { client, calls } = pagedFake({ data: [wWin(wrow('a', 'sa-1'))] })
    await loadWindowDmcsBySa(client, WB)
    expect(calls).toHaveLength(1)
    expect(calls[0].table).toBe('sa_payroll_dmcs')
    expect(calls[0].select).toContain('payroll_periods!inner(start_date, end_date)')
    expect(calls[0].in).toEqual([['sa_id', ['sa-1', 'sa-2']]])
    expect(calls[0].eq).toEqual([
      ['payroll_periods.start_date', '2026-05-01'],
      ['payroll_periods.end_date', '2026-05-15'],
    ])
  })
  it('twins across period ids collapse to one DMC per SA (submitted beats draft); embed stripped', async () => {
    const sub = wrow('b', 'sa-1', { submitted_at: '2026-05-16T00:00:00Z', payroll_period_id: 'p-twin' })
    const { client } = pagedFake({ data: [wWin(wrow('a', 'sa-1')), wWin(sub), wWin(wrow('c', 'sa-2'))] })
    const out = await loadWindowDmcsBySa(client, WB)
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.bySa.get('sa-1')).toEqual(sub)
    expect(out.bySa.get('sa-2')?.id).toBe('c')
    expect('payroll_periods' in (out.bySa.get('sa-1') as object)).toBe(false)
  })
  it('pages with a stable order: every page is ordered by id THEN ranged (0-999, then 1000-1999), and all pages are used', async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => wWin(wrow(`d${String(i).padStart(4, '0')}`, 'sa-1', { created_at: '2026-05-01T00:00:00Z' })))
    const page2 = [wWin(wrow('z-last', 'sa-2'))]
    const { client, ops } = pagedFake({ pages: [page1, page2] })
    const out = await loadWindowDmcsBySa(client, WB)
    expect(ops).toEqual(['order:id:asc', 'range:0-999', 'order:id:asc', 'range:1000-1999'])
    expect(out.ok).toBe(true)
    if (out.ok) expect(out.bySa.get('sa-2')?.id).toBe('z-last')   // a row that only exists on page 2
  })
  it('no SA ids → ok with an empty map and no query', async () => {
    const { client, calls } = pagedFake({ data: [] })
    const out = await loadWindowDmcsBySa(client, { ...WB, saIds: [] })
    expect(out).toEqual({ ok: true, bySa: new Map() })
    expect(calls).toHaveLength(0)
  })
  it('a failed read is { ok: false } — never an empty "all draft" map — and the cause is logged', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = pagedFake({ error: { message: 'boom' } })
    expect(await loadWindowDmcsBySa(client, WB)).toEqual({ ok: false })
    expect(err).toHaveBeenCalledWith(expect.stringContaining('batch read failed'), expect.objectContaining({ message: 'boom' }))
    err.mockRestore()
  })
})

describe('rollupStatusLabel / WINDOW_STATUS_TITLE', () => {
  it('a failed read is unknown for every SA, never draft', () => {
    expect(rollupStatusLabel({ ok: false }, 'sa-1')).toBe('unknown')
    expect(WINDOW_STATUS_TITLE.unknown).toBe('Unknown')
  })
  it('a good read maps by SA; an SA with no DMC is draft', () => {
    const bySa = pickWindowDmcsBySa([wrow('a', 'sa-1', { review_status: 'approved', submitted_at: 'x' })])
    expect(rollupStatusLabel({ ok: true, bySa }, 'sa-1')).toBe('approved')
    expect(rollupStatusLabel({ ok: true, bySa }, 'sa-2')).toBe('draft')
  })
  it('Title Case map keeps the existing PDF labels', () => {
    expect(WINDOW_STATUS_TITLE).toMatchObject({ approved: 'Approved', denied: 'Denied', submitted: 'Submitted', draft: 'Draft' })
  })
})
